import {
	matchPluginRouteSegments,
	normalizePluginRouteRequestPath,
	parsePluginRoutePath,
	PLUGIN_HTTP_METHODS,
	PLUGIN_ID_PATTERN,
	PLUGIN_ROUTE_ACCESS_LEVEL_SET,
	type PluginHttpMethod,
	type PluginHttpRequest,
	type PluginHttpResponse,
	type PluginHttpRoute,
	type PluginHttpStream,
	type PluginRoutePathSegment,
	pluginRouteSegmentsConflict,
} from "@reelvault/sdk/plugin";
import type { TSchema } from "@sinclair/typebox";
import { TypeCompiler } from "@sinclair/typebox/compiler";
import { Value } from "@sinclair/typebox/value";

import { DomainError } from "@/utils/errors/domain.errors";
import { isRecord } from "@/utils/types/type.utils";

const PLUGIN_HTTP_METHOD_SET: ReadonlySet<string> = new Set(PLUGIN_HTTP_METHODS);

/** Upper bound for one plugin id in a URL; the `/ext/:pluginId` params schema uses the same cap. */
const MAX_PLUGIN_ID_LENGTH = 128;

/**
 * The plugin id rule for URL segments. The `/ext/:pluginId` root route carries it as a params
 * schema; the wildcard routes (plugin dispatch and UI assets) cannot declare one, so they check it here.
 */
export function isValidPluginRouteId(pluginId: string): boolean {
	return pluginId.length <= MAX_PLUGIN_ID_LENGTH && PLUGIN_ID_PATTERN.test(pluginId);
}

/** Compiled (or fallback) schema check captured at registration; returns true when the value matches. */
export type SchemaCheck = (value: unknown) => boolean;

/** Parses a request body value against its schema, returning the parsed value or throwing. */
export type BodyParser = (value: unknown) => unknown;

interface RegisteredPluginRoute {
	route: PluginHttpRoute;
	segments: readonly PluginRoutePathSegment[];
	checkParams?: SchemaCheck | undefined;
	checkQuery?: SchemaCheck | undefined;
	checkResponse?: SchemaCheck | undefined;
	parseBody?: BodyParser | undefined;
}

export interface ResolvedPluginRoute {
	route: PluginHttpRoute;
	params: Readonly<Record<string, string>>;
	checkParams?: SchemaCheck | undefined;
	checkQuery?: SchemaCheck | undefined;
	checkResponse?: SchemaCheck | undefined;
	parseBody?: BodyParser | undefined;
}

/** Bad client data in one part of a plugin route request; `part` is safe to interpolate in translations. */
export class PluginRouteValidationError extends DomainError {
	constructor(part: "params" | "query" | "body", cause?: unknown) {
		super("validation", `Plugin HTTP ${part} did not match its schema`, {
			code: "plugin.route_request_invalid",
			params: { part },
			...(cause === undefined ? {} : { cause }),
		});
		this.name = "PluginRouteValidationError";
	}
}

export class PluginRouteRegistry {
	private readonly routesByPlugin = new Map<string, RegisteredPluginRoute[]>();

	register(pluginId: string, routes: readonly PluginHttpRoute[]): void {
		if (routes.length === 0) return;

		const candidates = routes.map((route) => this.createRegisteredRoute(route));
		const existingRoutes = this.routesByPlugin.get(pluginId) ?? [];

		for (const [index, candidate] of candidates.entries()) {
			const conflictsWithExisting = existingRoutes.some((route) => routesConflict(route, candidate));
			const conflictsWithSibling = candidates.some((route, siblingIndex) => siblingIndex !== index && routesConflict(route, candidate));
			if (conflictsWithExisting || conflictsWithSibling) {
				throw new DomainError(
					"validation",
					`Plugin HTTP route conflicts with an existing route: ${candidate.route.method} ${candidate.route.path}`,
					{
						code: "plugin.route_conflict",
						params: { method: candidate.route.method, path: candidate.route.path },
					},
				);
			}
		}

		this.routesByPlugin.set(pluginId, [...existingRoutes, ...candidates]);
	}

	unregisterPlugin(pluginId: string): void {
		this.routesByPlugin.delete(pluginId);
	}

	resolve(pluginId: string, method: string, path: string): ResolvedPluginRoute | undefined {
		const normalizedPath = normalizePluginRouteRequestPath(path);
		for (const route of this.routesByPlugin.get(pluginId) ?? []) {
			if (route.route.method !== method) continue;

			const params = matchPluginRouteSegments(route.segments, normalizedPath);
			if (params)
				return {
					route: route.route,
					params,
					checkParams: route.checkParams,
					checkQuery: route.checkQuery,
					checkResponse: route.checkResponse,
					parseBody: route.parseBody,
				};
		}

		return undefined;
	}

	async dispatch(route: ResolvedPluginRoute, request: PluginHttpRequest): Promise<PluginHttpResponse> {
		assertRequestPart(route.checkParams, route.route.params, request.params, "params");
		assertRequestPart(route.checkQuery, route.route.query, request.query, "query");
		const body = parseRequestBody(route.parseBody, route.route.body, request.body);

		const isPublic = route.route.access === "public";
		const parsedRequest: PluginHttpRequest = {
			params: request.params,
			query: request.query,
			body,
			headers: request.headers,
			rawBody: request.rawBody,
			isPublic,
			// Public handlers never see a caller identity, even with a session attached.
			user: isPublic ? { id: "", role: "public" } : request.user,
		};

		const response = await route.route.handler(parsedRequest);
		if (!isPluginHttpResponse(response))
			throw new DomainError("validation", "Plugin HTTP route must return a response object", { code: "plugin.route_response_invalid" });

		// A stream is validated by its shape, not by the declared body schema.
		if (!response.stream && route.route.response) {
			const responseMatches = route.checkResponse ? route.checkResponse(response.body) : Value.Check(route.route.response, response.body);
			if (!responseMatches)
				throw new DomainError("validation", "Plugin HTTP response did not match its schema", { code: "plugin.route_response_schema" });
		}

		return response;
	}

	private createRegisteredRoute(route: PluginHttpRoute): RegisteredPluginRoute {
		const method = route.method;
		if (!isPluginHttpMethod(method))
			throw new DomainError("validation", "Unsupported plugin HTTP method", { code: "plugin.route_method_unsupported" });

		if (!PLUGIN_ROUTE_ACCESS_LEVEL_SET.has(route.access)) {
			throw new DomainError("validation", "Plugin HTTP route access must be 'admin', 'public' or 'user'", {
				code: "plugin.route_access_invalid",
			});
		}

		if (typeof route.handler !== "function")
			throw new DomainError("validation", "Plugin HTTP route handler is required", { code: "plugin.route_handler_missing" });

		const parsedPath = parsePluginRoutePath(route.path);
		if (!parsedPath.ok) {
			throw new DomainError("validation", parsedPath.refusal.message, { code: parsedPath.refusal.code });
		}

		return {
			route,
			segments: parsedPath.segments,
			checkParams: compileSchemaCheck(route.params),
			checkQuery: compileSchemaCheck(route.query),
			checkResponse: compileSchemaCheck(route.response),
			parseBody: compileBodyParser(route.body),
		};
	}
}

function assertRequestPart(check: SchemaCheck | undefined, schema: TSchema | undefined, value: unknown, name: "params" | "query"): void {
	if (!schema) return;

	const matches = check ? check(value) : Value.Check(schema, value);
	if (!matches) {
		throw new PluginRouteValidationError(name);
	}
}

/**
 * Compiles a schema check once at registration. Schemas the compiler cannot handle
 * (external `$ref`s, plain JSON schemas without TypeBox kinds) and RegExp schemas
 * (whose compiled form rejects non-string values the interpreted check accepts)
 * keep the interpreted check, preserving its exact decisions and error propagation.
 */
function compileSchemaCheck(schema: TSchema | undefined): SchemaCheck | undefined {
	if (!schema) return undefined;

	if (containsRegExpSchema(schema)) return (value) => Value.Check(schema, value);

	try {
		const compiled = TypeCompiler.Compile(schema);
		return (value) => compiled.Check(value);
	} catch {
		return (value) => Value.Check(schema, value);
	}
}

function containsRegExpSchema(schema: TSchema): boolean {
	return schemaContains(schema, (node) => node.type === "RegExp" && typeof node.source === "string");
}

/**
 * Any `default` key anywhere in the schema graph (a superset of the schema nodes
 * Value.Default reads, so a property literally named `default` also matches).
 * Such schemas stay on the interpreted parse, which applies defaults.
 */
function containsDefault(schema: TSchema): boolean {
	return schemaContains(schema, (node) => Object.hasOwn(node, "default"));
}

function schemaContains(schema: TSchema, matches: (node: Record<string, unknown>) => boolean): boolean {
	const seen = new Set<object>();
	const pending: unknown[] = [schema];

	while (pending.length > 0) {
		const node = pending.pop();
		if (typeof node !== "object" || node === null || seen.has(node)) continue;

		seen.add(node);
		if (isRecord(node) && matches(node)) return true;

		const children: unknown[] = Array.isArray(node) ? node : Object.values(node);
		pending.push(...children);
	}

	return false;
}

const compiledBodyParsers = new WeakMap<TSchema, BodyParser | undefined>();

/**
 * Compiles a body parser once per schema object (memoized). `Value.Parse` runs
 * Clone → Clean → Default → Convert → Assert → Decode; with no `default` anywhere
 * the Default step is a no-op, so the compiled parser replays Clone → Clean →
 * Convert and lets the compiled check replace the interpreted Assert, preserving
 * unknown-key stripping, coercion and clone isolation. Schemas with defaults,
 * RegExp schemas (see compileSchemaCheck) and schemas the compiler cannot handle
 * return undefined and keep the interpreted `Value.Parse`.
 */
function compileBodyParser(schema: TSchema | undefined): BodyParser | undefined {
	if (!schema) return undefined;
	if (compiledBodyParsers.has(schema)) return compiledBodyParsers.get(schema);

	const parser = createBodyParser(schema);
	compiledBodyParsers.set(schema, parser);
	return parser;
}

function createBodyParser(schema: TSchema): BodyParser | undefined {
	if (containsDefault(schema) || containsRegExpSchema(schema)) return undefined;

	let compiled: ReturnType<typeof TypeCompiler.Compile>;
	try {
		compiled = TypeCompiler.Compile(schema);
	} catch {
		return undefined;
	}

	return (value) => {
		const converted = Value.Convert(schema, Value.Clean(schema, Value.Clone(value)));
		if (!compiled.Check(converted)) {
			// Rejected bodies keep the interpreted Assert error (and acceptance, should
			// the compiled check ever disagree with the interpreted one).
			Value.Assert(schema, converted);
			return Value.Decode(schema, converted);
		}
		return compiled.Decode(converted);
	};
}

function parseRequestBody(parser: BodyParser | undefined, schema: TSchema | undefined, value: unknown): unknown {
	if (!schema) return value;

	try {
		return parser ? parser(value) : Value.Parse(schema, value);
	} catch (error) {
		throw new PluginRouteValidationError("body", error);
	}
}

function routesConflict(left: RegisteredPluginRoute, right: RegisteredPluginRoute): boolean {
	if (left.route.method !== right.route.method) return false;

	return pluginRouteSegmentsConflict(left.segments, right.segments);
}

function isPluginHttpMethod(value: string): value is PluginHttpMethod {
	return PLUGIN_HTTP_METHOD_SET.has(value);
}

function isPluginHttpResponse(value: unknown): value is PluginHttpResponse {
	if (!isRecord(value)) return false;

	const status = value.status;
	if (status !== undefined && (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599)) {
		return false;
	}

	const headers = value.headers;
	if (headers !== undefined) {
		if (!isRecord(headers)) return false;

		for (const headerValue of Object.values(headers)) {
			if (typeof headerValue !== "string") return false;
		}
	}

	return value.stream === undefined || isPluginHttpStream(value.stream);
}

function isPluginHttpStream(value: unknown): value is PluginHttpStream {
	if (value instanceof ReadableStream) return true;

	return typeof value === "object" && value !== null && Symbol.asyncIterator in value && typeof value[Symbol.asyncIterator] === "function";
}

export const pluginRoutesRegistry = new PluginRouteRegistry();
