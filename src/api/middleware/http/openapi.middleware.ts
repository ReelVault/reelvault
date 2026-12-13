import type { ElysiaOpenAPIConfig } from "@elysiajs/openapi";
import Elysia from "elysia";
import { buildJsonResponse } from "@/api/utils/etag.utils";
import { serverConfig } from "@/config/server/server.config";
import { createHash } from "@/utils/crypto/crypto.utils";
import { isRecord } from "@/utils/types/type.utils";

/** The spec is immutable for a running server: one serialize, one validator, one hour of reuse. */
const OPENAPI_CACHE_CONTROL = "public, max-age=3600";
const OPENAPI_VARY = "Accept-Encoding";

interface SerializedSpec {
	body: string;
	byteLength: number;
	etag: string;
	encoded: Map<string, Uint8Array<ArrayBuffer>>;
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
		{ name: "My Profile & Playback", description: "Current account, playback progress, watchlist and history" },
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
	],
	components: {
		securitySchemes: {
			cookieAuth: {
				type: "apiKey",
				in: "cookie",
				name: "better-auth.session_token",
				description: "Session cookie set by the auth endpoint",
			},
			profileHeader: {
				type: "apiKey",
				in: "header",
				name: "x-profile-id",
				description: "Optional profile ID header (alternative to cookie)",
			},
		},
	},
	security: [{ cookieAuth: [] }],
} satisfies NonNullable<ElysiaOpenAPIConfig["documentation"]>;

/**
 * Interactive API reference at `/openapi`. Public by design (the spec is the
 * contract for external integrations); `OPENAPI_DOCS_ENABLED=false` removes
 * the route entirely on deployments that do not want the surface enumerated.
 */
export const openapiMiddleware = new Elysia({ name: "OpenAPI" });

if (serverConfig.api.openapi.enabled) {
	const { default: openapi } = await import("@elysiajs/openapi");
	const specPath = `${serverConfig.api.openapi.path}/json`;
	let serializedSpec: SerializedSpec | undefined;

	const respond = async (request: Request, spec: SerializedSpec): Promise<Response> =>
		await buildJsonResponse({
			body: spec.body,
			bodyByteLength: spec.byteLength,
			etag: spec.etag,
			cacheControl: OPENAPI_CACHE_CONTROL,
			vary: OPENAPI_VARY,
			acceptEncoding: request.headers.get("accept-encoding") ?? "",
			ifNoneMatch: request.headers.get("if-none-match"),
			encoded: spec.encoded,
		});

	// A warm hit skips the OpenAPI handler, the JSON.stringify and the compression
	// hook (mapResponse ignores pre-built Responses). The first request captures the
	// plugin's own document, so the published bytes stay identical to its output.
	// Capture lives in onAfterHandle, not mapResponse: compression is a mapResponse
	// hook registered earlier, so it would turn the document into a Response before
	// a mapResponse capture could see the record — an Accept-Encoding first request
	// would then never prime the cache. onAfterHandle runs before every mapResponse
	// hook regardless of registration order, and its pre-built Response (compressed
	// per negotiated encoding, memoized on the spec) is one the compression hook
	// passes through untouched.
	openapiMiddleware
		.use(
			new Elysia({ name: "OpenApiSpecCache" })
				.onBeforeHandle(async ({ path, request }) => {
					let cached: Response | undefined;
					if (request.method === "GET" && path === specPath && serializedSpec) {
						cached = await respond(request, serializedSpec);
					}

					return cached;
				})
				.onAfterHandle(async ({ path, request, responseValue }) => {
					let generated: Response | undefined;
					// A spec request that races route registration can see an empty document;
					// caching it would keep `/openapi/json` at `{}` for the process lifetime.
					const isPublishedSpec =
						request.method === "GET" &&
						path === specPath &&
						isRecord(responseValue) &&
						isRecord(responseValue.paths) &&
						Object.keys(responseValue.paths).length > 0;
					if (isPublishedSpec && !serializedSpec) {
						const body = JSON.stringify(responseValue);
						serializedSpec = {
							body,
							byteLength: Buffer.byteLength(body),
							etag: `"${createHash("sha256").update(body).digest("hex")}"`,
							encoded: new Map(),
						};
						generated = await respond(request, serializedSpec);
					}

					return generated;
				})
				.as("global"),
		)
		.use(
			openapi({
				path: serverConfig.api.openapi.path,
				documentation: openApiDocumentation,
			}),
		);
}
