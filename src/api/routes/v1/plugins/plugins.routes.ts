import { type ApiKeyScope, PluginRuntimeStatusSchema } from "@reelvault/sdk/common";
import type { PluginHttpStream } from "@reelvault/sdk/plugin";
import Elysia, { type HTTPHeaders, type StatusMap, t } from "elysia";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { rateLimitMiddleware } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel } from "@/api/schemas/common/common.schema";
import { PluginIdParams } from "@/api/schemas/common/route-params.schema";
import { serverConfig } from "@/config/server/server.config";
import { MINUTE } from "@/config/server/server.constants";
import { pluginManager } from "@/plugins/lifecycle/plugin.manager";
import {
	type PluginRouteDispatchInput,
	type PluginRouteDispatchResult,
	pluginRouteDispatchService,
} from "@/services/plugins/plugin-route-dispatch.service";
import { timeoutSignal } from "@/utils/async/cancellation.utils";
import { raceWithAbort } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { getStampedClientIp } from "@/utils/http/client-ip.utils";
import { getNormalizedPathname, getSearchParams } from "@/utils/http/http.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { isNotNullish } from "@/utils/types/type.utils";

const logger = createLogger("PluginRoutes");

/** Hop-by-hop / security-sensitive headers a plugin must not set on the host response. */
const FORBIDDEN_PLUGIN_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
	"set-cookie",
	"set-cookie2",
	"content-length",
	"content-encoding",
	"transfer-encoding",
	"connection",
	"keep-alive",
	"upgrade",
	"te",
	"trailer",
	"proxy-authenticate",
	"proxy-authorization",
	"host",
]);

/** The request fields a plugin route dispatch reads from the Elysia context. */
interface PluginRouteContext {
	params: { pluginId: string; "*"?: string };
	request: Request;
	set: { status?: number | keyof StatusMap; headers: HTTPHeaders };
	/** Elysia's already-parsed body; undefined when it left the body unparsed. */
	body: unknown;
	user: { id?: string; role?: string; name?: string | undefined } | null | undefined;
	profile?: { id: string; name?: string | undefined } | null | undefined;
	profileLocked?: boolean | undefined;
	apiKey?: { scope: ApiKeyScope } | null | undefined;
}

/** Raw bytes captured before Elysia parses JSON, keyed by request (garbage collected with it). */
const rawBodies = new WeakMap<Request, Uint8Array | undefined>();

// Plugin-owned routes can do arbitrary work; bound them per profile so a
// single account cannot hammer any plugin endpoint. The global limiter
// only exempts playback segments, so this is additive.
const pluginRouteOptions = {
	rateLimit: { name: "plugin-route", max: 300, windowMs: MINUTE, perParam: "pluginId" },
	// Plugin-owned payload: the plugin's declared response schema validates it.
	response: t.Unknown(),
};

/** The dispatch operations, one explicit operation id per method and path shape. */
const PLUGIN_ROUTE_OPERATIONS = [
	{ method: "GET", root: "getExtPluginRoot", wildcard: "getExtPluginWildcard" },
	{ method: "POST", root: "createExtPluginRoot", wildcard: "createExtPluginWildcard" },
	{ method: "PUT", root: "putExtPluginRoot", wildcard: "putExtPluginWildcard" },
	{ method: "PATCH", root: "updateExtPluginRoot", wildcard: "updateExtPluginWildcard" },
	{ method: "DELETE", root: "deleteExtPluginRoot", wildcard: "deleteExtPluginWildcard" },
] as const;

const extApp = new Elysia({ prefix: "/ext", tags: ["Plugins"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.onRequest(async ({ request }) => {
		// Elysia runs an onRequest hook for every route of the app, not only this plugin's. Cloning
		// and draining the body of an unrelated upload stalls it once it outgrows the stream buffer
		// (about 1 MiB), so only the plugin dispatch routes read their body here.
		if (request.body && isPluginDispatchPath(getNormalizedPathname(request))) {
			// Clone first: Elysia parses JSON from the original stream after this hook.
			rawBodies.set(request, await readRawBody(request.clone(), serverConfig.plugins.runtime.maxRouteBodyBytes));
		}
	});

// Each method is registered on its own, not with `.all`: Elysia matches a request's method before it
// tries any-method routes, and the bundled web UI's GET catch-all would otherwise take every plugin GET.
for (const { method, root, wildcard } of PLUGIN_ROUTE_OPERATIONS) {
	// Root routes validate pluginId through the params schema. The nested wildcard
	// cannot carry one: Elysia's exactMirror cannot compile a TypeBox object that
	// owns the "*" key, which silently kills the route. pluginId is re-validated
	// in the dispatch service instead.
	extApp.route(method, "/:pluginId", handlePluginRouteDispatch, {
		...pluginRouteOptions,
		params: PluginIdParams,
		detail: {
			operationId: root,
			summary: "Dispatch a plugin route at its root",
			description: "Dispatches a declared plugin route through the core authorization and lifecycle boundary.",
		},
	});
	extApp.route(method, "/:pluginId/*", handlePluginRouteDispatch, {
		...pluginRouteOptions,
		detail: {
			operationId: wildcard,
			summary: "Dispatch a plugin route under a sub-path",
			description: "Dispatches a declared plugin route through the core authorization and lifecycle boundary.",
		},
	});
}

/** Routes a plugin declares itself, served under `/ext/:pluginId/*` through the core authorization and lifecycle boundary. */
export const extRoutes = extApp;

/** The installed plugins and their lifecycle states. */
export const pluginsRoutes = new Elysia({ prefix: "/plugins", tags: ["Plugins"] })
	.use(commonModel)
	.use(authMiddleware)
	.get(
		"/",
		async () => {
			return await pluginManager.getStatus();
		},
		{
			// The status list stays authenticated. Only the dispatch routes below
			// are optional-auth, because public plugin routes must answer anonymously.
			auth: true,
			response: {
				200: t.Array(PluginRuntimeStatusSchema),
			},
			detail: {
				operationId: "listPlugins",
				summary: "Lists all installed plugins and their lifecycle states",
				description: "Lists all installed plugins and their lifecycle states.",
			},
		},
	);

type SuccessfulPluginRouteResult = Extract<PluginRouteDispatchResult, { type: "success" }>;

async function handlePluginRouteDispatch({ params, request, set, body, user, profile, profileLocked, apiKey }: PluginRouteContext) {
	// Bytes were read once in onRequest, before Elysia's JSON parser saw the body.
	const rawBody = rawBodies.get(request);
	const headersObj: Record<string, string> = {};
	for (const [key, value] of request.headers.entries()) {
		const name = key.toLowerCase();
		// The raw forwarding chain is client-controlled; plugins read the trusted
		// address from CLIENT_IP_HEADER instead. It is re-added below as that one
		// attested value, so a recipe that still reads X-Forwarded-For cannot be
		// bypassed by a forged header.
		if (name === "x-forwarded-for") continue;
		headersObj[name] = value;
	}
	const clientIp = getStampedClientIp(request.headers);
	if (clientIp) headersObj["x-forwarded-for"] = clientIp;
	const input: PluginRouteDispatchInput = {
		pluginId: params.pluginId,
		method: request.method,
		path: params["*"] === undefined ? "/" : `/${params["*"]}`,
		query: Object.fromEntries(getSearchParams(request.url)),
		headers: headersObj,
		body: requestJsonBody(request.headers.get("content-type"), body, rawBody),
		rawBody,
		user: {
			id: user?.id ?? "",
			role: user?.role ?? "user",
			...(user?.name ? { name: user.name } : {}),
			...(profile ? { profileId: profile.id } : {}),
			...(profile?.name ? { profileName: profile.name } : {}),
			...(profileLocked === true ? { profileLocked: true } : {}),
			...(apiKey ? { apiKeyScope: apiKey.scope } : {}),
		},
	};
	const result = await pluginRouteDispatchService.dispatch(input);
	assertSuccess(result);
	const headers = safePluginHeaders(result.headers);

	if (result.stream) {
		return streamResponse(result.status, headers, result.stream, request, params.pluginId);
	}

	for (const [key, value] of Object.entries(headers)) set.headers[key] = value;
	set.status = result.status;

	// The plugin owns this body, including a fail() envelope. Plugin-authored codes are
	// not server ErrorCodes (custom plugin codes are a pending contract decision), so they
	// pass through verbatim; the SDK client leaves an uncatalogued code undefined.
	return result.body;
}

function assertSuccess(result: PluginRouteDispatchResult): asserts result is SuccessfulPluginRouteResult {
	if (result.type === "not_found") throw new DomainError("not_found", "Plugin route not found", { code: "plugin.route_not_found" });
	if (result.type === "forbidden") throw new DomainError("forbidden", result.message, { code: result.code ?? "plugin.route_forbidden" });
	if (result.type === "invalid_request") {
		throw new DomainError("validation", result.message, {
			code: "plugin.route_request_invalid",
			...(result.params ? { params: result.params } : {}),
		});
	}
}

function safePluginHeaders(headers: Record<string, string> | undefined): Record<string, string> {
	const safe: Record<string, string> = {};
	if (!headers) return safe;

	for (const [key, value] of Object.entries(headers)) {
		if (FORBIDDEN_PLUGIN_RESPONSE_HEADERS.has(key.toLowerCase())) continue;
		safe[key] = value;
	}

	return safe;
}

/** Streams are bounded by the same route deadline plus a longer total stream deadline. */
function streamResponse(
	status: number,
	headers: Record<string, string>,
	stream: PluginHttpStream,
	request: Request,
	pluginId: string,
): Response {
	const signal = timeoutSignal(serverConfig.plugins.runtime.streamTimeoutMs, request.signal);
	const context = { pluginId, path: getNormalizedPathname(request) };

	return new Response(toStream(boundedChunks(stream, signal), context), { status, headers });
}

function toStream(chunks: AsyncIterable<Uint8Array>, context: Record<string, unknown>): ReadableStream<Uint8Array> {
	const iterator = chunks[Symbol.asyncIterator]();
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const next = await iterator.next();
				if (next.done) {
					await iterator.return?.();
					controller.close();
					return;
				}
				controller.enqueue(next.value);
			} catch (error) {
				// Headers are already sent, so the client can only see the connection end;
				// the log is the one place the plugin failure is recorded.
				logger.error("Plugin response stream failed", error, context);
				throw error;
			}
		},
		async cancel() {
			try {
				await iterator.return?.();
			} catch (error) {
				logger.error("Plugin response stream cleanup failed", error, context);
			}
		},
	});
}

async function* boundedChunks(source: PluginHttpStream, signal: AbortSignal): AsyncGenerator<Uint8Array> {
	if (source instanceof ReadableStream) {
		const reader = source.getReader();
		try {
			while (!signal.aborted) {
				const { done, value } = await raceWithAbort(reader.read(), signal, "Plugin route stream aborted");
				if (done) return;
				yield value;
			}
		} finally {
			// Cancel the plugin's source so a timed-out or disconnected stream stops producing.
			if (signal.aborted) await reader.cancel(signal.reason).catch(ignoreCleanupFailure);
			reader.releaseLock();
		}
		return;
	}

	const iterator = source[Symbol.asyncIterator]();
	try {
		while (!signal.aborted) {
			const next = await raceWithAbort(iterator.next(), signal, "Plugin route stream aborted");
			if (next.done) return;
			const value: unknown = next.value;
			if (!(value instanceof Uint8Array))
				throw new DomainError("validation", "Plugin route stream produced a non-byte chunk", {
					code: "plugin.route_stream_invalid",
				});
			yield value;
		}
	} finally {
		if (signal.aborted) await iterator.return?.().catch(ignoreCleanupFailure);
	}
}

/** A source that fails while being cancelled must not mask the original abort. */
function ignoreCleanupFailure(): void {
	// Cleanup is best effort; the stream is already ending.
}

/** `/v1/ext/<pluginId>/...` — the routes that hand a raw body to a plugin (never `/v1/admin/plugins/...`). */
const PLUGIN_DISPATCH_PATH = /^(?:\/v1)?\/ext\//;

function isPluginDispatchPath(pathname: string): boolean {
	return PLUGIN_DISPATCH_PATH.test(pathname);
}

/** A declared content-length the native reader may trust up to the cap; anything else streams. */
function declaredContentLength(header: string | null): number | null {
	if (header === null) return null;
	const value = Number(header);
	if (!Number.isInteger(value) || value < 0) return null;
	return value;
}

function routeBodyTooLarge(maxBytes: number): DomainError {
	return new DomainError("validation", "Plugin route request body exceeds its limit", {
		code: "plugin.route_body_too_large",
		params: { maxBytes },
	});
}

async function readRawBody(request: Request, maxBytes: number): Promise<Uint8Array | undefined> {
	if (!request.body) return undefined;

	// A body whose declared length fits the cap is read natively in one call instead of a
	// chunk loop plus a concat copy. The actual byte length is still checked against the cap:
	// a declared length can lie, and the streamed path below rejects on actual bytes.
	const declaredLength = declaredContentLength(request.headers.get("content-length"));
	if (isNotNullish(declaredLength) && declaredLength <= maxBytes) {
		const buffer = await request.arrayBuffer();
		if (buffer.byteLength > maxBytes) throw routeBodyTooLarge(maxBytes);
		return buffer.byteLength === 0 ? undefined : new Uint8Array(buffer);
	}

	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel();
				throw routeBodyTooLarge(maxBytes);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}

	if (total === 0) return undefined;
	const raw = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		raw.set(chunk, offset);
		offset += chunk.byteLength;
	}

	return raw;
}

/**
 * The JSON body a plugin receives. Elysia's default parser already parsed the JSON content types it
 * recognizes, so only a body it left unparsed is decoded again: a content type that merely contains
 * `application/json` is parsed as something else (text) by Elysia and keeps its JSON interpretation.
 */
function requestJsonBody(contentType: string | null, parsedBody: unknown, rawBody: Uint8Array | undefined): unknown {
	if (!contentType?.includes("application/json")) return undefined;
	if (contentType.startsWith("application/json") && parsedBody !== undefined) return parsedBody;
	if (!rawBody) return undefined;

	try {
		return JSON.parse(new TextDecoder().decode(rawBody));
	} catch (error) {
		// A plugin must not receive `undefined` for both "no body" and "the client sent broken JSON".
		throw new DomainError("validation", "Request body is not valid JSON", { cause: error, code: "validation.invalid_request" });
	}
}
