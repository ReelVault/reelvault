import type { ElysiaOpenAPIConfig } from "@elysiajs/openapi";
import Elysia, { type AnyElysia } from "elysia";

import { buildJsonResponse } from "@/api/utils/etag.utils";
import { serverConfig } from "@/config/server/server.config";
import { createHash } from "@/utils/crypto/crypto.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { isRecord } from "@/utils/types/type.utils";

import { describeSpecParameters } from "./openapi-parameter-descriptions.utils";
import { enforceOpenApiBudget } from "./rate-limit.middleware";

const logger = createLogger("OpenApiMiddleware");

/** The spec is immutable for a running server: one serialize, one validator, one hour of reuse. */
const OPENAPI_CACHE_CONTROL = "public, max-age=3600";
const OPENAPI_VARY = "Accept-Encoding";
/** Handed to the plugin explicitly: the boot assembly repeats it, so both sides must read one constant. */
const OPENAPI_VERSION = "3.1.2";

interface SerializedSpec {
	body: string;
	byteLength: number;
	etag: string;
	encoded: Map<string, Uint8Array<ArrayBuffer>>;
	prebuiltResponses: Map<string, Response>;
}

const specPath = `${serverConfig.api.openapi.path}/json`;
/** The docs page is served on both the bare path and the trailing-slash form. */
const docsPath = serverConfig.api.openapi.path;
const docsIndexPath = `${docsPath}/`;

/** The header is the primary anti-indexing signal; the UI page repeats it in markup as well. */
const ROBOTS_META_TAG = '<meta name="robots" content="noindex, nofollow">';
/** Pinned API reference bundle and its Subresource Integrity digest, so a CDN change cannot run unreviewed script. */
const SCALAR_API_REFERENCE_VERSION = "1.89.0";
const SCALAR_CDN_URL = `https://cdn.jsdelivr.net/npm/@scalar/api-reference@${SCALAR_API_REFERENCE_VERSION}/dist/browser/standalone.min.js`;
const SCALAR_INTEGRITY = "sha384-xe2T/vWpnA8/GyHv6E94/qAF/Ajwj9UzVI2Q5fRon0voFzu5RRIIc+3+XDsFp5zB";
const UNPINNED_SCALAR_SCRIPT = `<script src="${SCALAR_CDN_URL}" crossorigin></script>`;
const PINNED_SCALAR_SCRIPT = `<script src="${SCALAR_CDN_URL}" crossorigin integrity="${SCALAR_INTEGRITY}"></script>`;
const HTML_HEAD_TAG = "<head>";

function isResponseThunk(value: unknown): value is () => unknown {
	return typeof value === "function";
}

/** Elysia hands a static route value to hooks as the thunk it stores, not the Response itself. */
function resolveStaticResponse(value: unknown): Response | undefined {
	if (value instanceof Response) return value;
	if (!isResponseThunk(value)) return undefined;

	const resolved = value();

	return resolved instanceof Response ? resolved : undefined;
}

/**
 * Rewrites the docs page Response. The stored page Response is reused for every
 * request (Elysia clones it per handler call), so this reads a clone and leaves
 * the original unconsumed.
 */
function injectRobotsMeta(response: Response): Promise<Response> {
	return response
		.clone()
		.text()
		.then(
			(html) =>
				new Response(
					html.replace(HTML_HEAD_TAG, `${HTML_HEAD_TAG}${ROBOTS_META_TAG}`).replace(UNPINNED_SCALAR_SCRIPT, PINNED_SCALAR_SCRIPT),
					{
						status: response.status,
						headers: response.headers,
					},
				),
		);
}

interface OpenApiSpecCache {
	/** Captures a published document; returns it only when this call captured it. */
	capture(responseValue: unknown): SerializedSpec | undefined;
	current(): SerializedSpec | undefined;
	/** Generates the document at boot and captures it; never throws. */
	prime(app: AnyElysia): boolean;
}

/**
 * One serialized spec per cache: the first published document wins, so the
 * request path and boot-time priming share one capture routine and the
 * served bytes stay identical either way.
 *
 * `generate` builds the document from the app. Boot passes the plugin's own
 * generator rather than invoking its spec route handler: that handler memoizes
 * the whole document on the plugin for the process lifetime, while the
 * serialized spec is all that is ever served afterwards.
 */
export function createOpenApiSpecCache(generate: (app: AnyElysia) => unknown): OpenApiSpecCache {
	let serializedSpec: SerializedSpec | undefined;

	const capture = (responseValue: unknown): SerializedSpec | undefined => {
		if (serializedSpec) return undefined;
		// A spec request that races route registration can see an empty document;
		// caching it would keep `/openapi/json` at `{}` for the process lifetime.
		const isPublishedSpec = isRecord(responseValue) && isRecord(responseValue.paths) && Object.keys(responseValue.paths).length > 0;
		if (!isPublishedSpec) return undefined;
		// The plugin emits field schemas verbatim and never a parameter description;
		// stamp the glossary onto this freshly generated document before serializing.
		const body = JSON.stringify(describeSpecParameters(responseValue));
		serializedSpec = {
			body,
			byteLength: Buffer.byteLength(body),
			etag: `"${createHash("sha256").update(body).digest("hex")}"`,
			encoded: new Map(),
			prebuiltResponses: new Map(),
		};
		return serializedSpec;
	};

	const prime = (app: AnyElysia): boolean => {
		if (serializedSpec) return true;
		let captured = false;
		try {
			captured = capture(generate(app)) !== undefined;
		} catch (error) {
			logger.warn("Failed to prime the OpenAPI spec at boot; the first request will generate it", { error });
		}

		return captured;
	};

	return { capture, current: () => serializedSpec, prime };
}

/** The cache the mounted middleware serves from; installed only when the OpenAPI surface is enabled. */
let openApiSpecCache: OpenApiSpecCache | undefined;

/** Primes the singleton cache from the assembled host app; the lazy request path stays intact as the fallback. */
export function primeOpenApiSpec(app: AnyElysia): boolean {
	return openApiSpecCache?.prime(app) ?? false;
}

/** Shared with the published-document parity test; the plugin consumes the same object. */
export const openApiDocumentation = {
	info: {
		title: serverConfig.api.openapi.title,
		description: serverConfig.api.openapi.description,
		version: serverConfig.api.openapi.version,
	},
	tags: [
		{ name: "Auth", description: "Authentication and session management" },
		{ name: "TwoFactor", description: "Two-factor authentication" },
		{ name: "Setup", description: "First-run server setup and administrator creation" },
		{ name: "Profiles", description: "User profile management and switching" },
		{ name: "Discover", description: "Home dashboard and content discovery" },
		{ name: "Downloads", description: "Offline download jobs" },
		{ name: "My Profile & Playback", description: "Current account, playback progress, lists and history" },
		{ name: "Metadata", description: "Movies and TV show metadata" },
		{ name: "Seasons", description: "TV show seasons" },
		{ name: "Episodes", description: "TV show episodes" },
		{ name: "People", description: "Cast and crew" },
		{ name: "Genres", description: "Genre management" },
		{ name: "Keywords", description: "Keyword management" },
		{ name: "Collections", description: "Movie/show collections" },
		{ name: "Companies", description: "Production companies" },
		{ name: "Libraries", description: "Media library configuration and scanning" },
		{ name: "Media Files", description: "Media file management and stream inspection" },
		{ name: "Playback Sessions", description: "HLS playback session lifecycle" },
		{ name: "Subtitles", description: "Subtitle tracks" },
		{ name: "Notifications", description: "Account and profile notification inbox" },
		{ name: "Images", description: "Image serving and management" },
		{ name: "Providers", description: "External metadata providers (TMDB, etc.)" },
		{ name: "Plugins", description: "Plugin management and configuration" },
		{ name: "Plugin UI", description: "Plugin UI asset serving" },
		{ name: "Admin", description: "Server administration and diagnostics" },
		{ name: "Health", description: "Server health check" },
		{ name: "Account", description: "The signed-in account, its password and devices" },
		{ name: "Announcement", description: "The public announcement banner" },
		{ name: "Lookup", description: "External metadata and subtitle lookups" },
		{ name: "Media Markers", description: "Timeline markers (intros, credits, chapters)" },
		{ name: "Playlists", description: "The caller's playlists and their items" },
		{ name: "Profile Policies", description: "Profile policies and the rules they can set" },
		{ name: "Realtime", description: "Realtime event socket" },
		{ name: "Search", description: "Catalog-wide search" },
		{ name: "Server", description: "Public server state and capabilities" },
		{ name: "Operations", description: "Prometheus metrics exposition" },
	],
	components: {
		securitySchemes: {
			cookieAuth: {
				type: "apiKey",
				in: "cookie",
				name: "better-auth.session_token",
				description:
					"Session cookie set by the auth endpoint. Over HTTPS it is named `__Secure-better-auth.session_token` (a `__Host-better-auth.session_token` cookie is accepted too); over plain HTTP the unprefixed name is used. A machine API key sent as `x-api-key: rv_...` is an alternative credential.",
			},
		},
	},
	security: [{ cookieAuth: [] }],
} satisfies NonNullable<ElysiaOpenAPIConfig["documentation"]>;

/**
 * The plugin's own document assembly (its `toFullSchema`), reproduced over the
 * exported `toOpenAPISchema` output: the same documentation object is merged the
 * same way and in the same key order (an overwritten key keeps its original
 * position, which the ETag depends on). This documentation carries no
 * `paths`/`components.schemas` overrides, so those two merges of the original
 * are the generated values alone. Keep in step with the plugin on upgrade - the
 * published-document parity test compares the result with its output.
 */
function assembleDocument(generated: { paths: Record<string, unknown>; components: { schemas: Record<string, unknown> } }): unknown {
	return {
		...openApiDocumentation,
		openapi: OPENAPI_VERSION,
		tags: openApiDocumentation.tags,
		// The plugin merges its info defaults under this documentation; every field
		// is set here, so the copy is the merged result.
		info: { ...openApiDocumentation.info },
		paths: { ...generated.paths },
		components: {
			...openApiDocumentation.components,
			schemas: { ...generated.components.schemas },
		},
	};
}

/**
 * Interactive API reference at `/openapi`. Public by design (the spec is the
 * contract for external integrations); `OPENAPI_DOCS_ENABLED=false` removes
 * the route entirely on deployments that do not want the surface enumerated.
 */
export const openapiMiddleware = new Elysia({ name: "OpenAPI" });

if (serverConfig.api.openapi.enabled) {
	const { default: openapi, toOpenAPISchema } = await import("@elysiajs/openapi");
	const specCache = createOpenApiSpecCache((app) =>
		assembleDocument(toOpenAPISchema(app, undefined, undefined, undefined, OPENAPI_VERSION)),
	);
	openApiSpecCache = specCache;

	const respond = (request: Request, spec: SerializedSpec): Response | Promise<Response> =>
		buildJsonResponse({
			body: spec.body,
			bodyByteLength: spec.byteLength,
			etag: spec.etag,
			cacheControl: OPENAPI_CACHE_CONTROL,
			vary: OPENAPI_VARY,
			acceptEncoding: request.headers.get("accept-encoding") ?? "",
			ifNoneMatch: request.headers.get("if-none-match"),
			encoded: spec.encoded,
			prebuiltResponses: spec.prebuiltResponses,
		});

	// A warm hit skips the OpenAPI handler, the JSON.stringify and the compression
	// hook (mapResponse ignores pre-built Responses). The boot prime and a first
	// request both capture one document, so the published bytes stay identical to
	// the plugin's own output. Capture lives in onAfterHandle, not mapResponse:
	// compression is a mapResponse hook registered earlier, so it would turn the
	// document into a Response before a mapResponse capture could see the record -
	// an Accept-Encoding first request would then never prime the cache.
	// onAfterHandle runs before every mapResponse hook regardless of registration
	// order, and its pre-built Response (compressed per negotiated encoding,
	// memoized on the spec) is one the compression hook passes through untouched.
	// The cache answers GET only: a HEAD spec request still runs the plugin handler
	// (its headers already differ from GET's) and would repopulate its memo.
	openapiMiddleware
		// The surface mounts before the rate limiter, so it pays its own budget here.
		// Registered first: a throttled request is refused before the spec is served.
		.use(
			new Elysia({ name: "OpenApiBudget" }).onBeforeHandle({ as: "global" }, ({ path, request, server, set }) => {
				if (path !== serverConfig.api.openapi.path && !path.startsWith(`${serverConfig.api.openapi.path}/`)) return;

				enforceOpenApiBudget({ request, server, set });
			}),
		)
		.use(
			new Elysia({ name: "OpenApiSpecCache" })
				.onBeforeHandle(({ path, request }) => {
					let cached: Response | Promise<Response> | undefined;
					const cachedSpec = specCache.current();
					if (request.method === "GET" && path === specPath && cachedSpec) {
						cached = respond(request, cachedSpec);
					}

					return cached;
				})
				.onAfterHandle(({ path, request, responseValue }) => {
					let generated: Response | Promise<Response> | undefined;
					const isSpecRequest = request.method === "GET" && path === specPath;
					const captured = isSpecRequest ? specCache.capture(responseValue) : undefined;
					if (captured) {
						generated = respond(request, captured);
					}

					return generated;
				})
				.as("global"),
		)
		// Before the plugin registers its routes: a hook only applies to routes
		// registered after it, and the UI page route is created by the plugin.
		// Kept synchronous: a global async hook taxes every request with a promise
		// and an await even when it early-returns, so the promise exists only on the
		// docs page path.
		.use(
			new Elysia({ name: "OpenApiRobotsMeta" }).onAfterHandle({ as: "global" }, ({ path, responseValue }) => {
				if (path !== docsPath && path !== docsIndexPath) return;

				const response = resolveStaticResponse(responseValue);
				if (!response) return;

				return injectRobotsMeta(response);
			}),
		)
		.use(
			openapi({
				path: serverConfig.api.openapi.path,
				openapiVersion: OPENAPI_VERSION,
				documentation: openApiDocumentation,
				scalar: { version: SCALAR_API_REFERENCE_VERSION },
			}),
		);
}
