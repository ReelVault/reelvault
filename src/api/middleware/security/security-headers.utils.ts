import { isImageAssetPath, isPluginUiPath, isWebApiPath } from "@/api/utils/route-classification.utils";
import { serverConfig } from "@/config/server/server.config";
import { resolveWebDistRoot } from "@/config/server/web-dist.utils";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";
import { isSecureRequest } from "@/utils/http/cookie-scheme.utils";
import { getNormalizedPathname } from "@/utils/http/http.utils";
import { isFiniteNumber } from "@/utils/types/type.utils";
import { appendCspSources } from "./csp.utils";

/** The small slice of Elysia's `set` that header application needs. */
export interface SecurityHeaderSet {
	headers: Record<string, unknown>;
	status?: number | string | undefined;
}

/**
 * Every response carries this anti-indexing header: a self-hosted server is
 * reached by its exact address, so nothing it serves may enter a search index.
 * `noarchive`/`nosnippet`/`noimageindex` also keep cached copies, text snippets
 * and image results out; `nofollow` stops a crawler from walking any link.
 */
export const ROBOTS_TAG_HEADER = "X-Robots-Tag";
export const ROBOTS_TAG_VALUE = "noindex, nofollow, noarchive, nosnippet, noimageindex";

/**
 * The web-UI policy with the plugins' sources merged in. The registry hands out
 * the same directives object until a plugin changes, so the merged policy is
 * cached against it — merging means splitting the policy into directives and
 * re-serializing it, which is pure overhead on every static response.
 */
let mergedWebUiPolicy: { directives: Record<string, string[]>; castEnabled: boolean; policy: string } | undefined;

/**
 * The Cast sender script. The web UI loads it from Google only while casting is switched on, so a server that does not use
 * casting keeps `script-src 'self'`.
 */
const CAST_SENDER_SCRIPT_SOURCE = "https://www.gstatic.com";

/** The web-UI policy with the sources loaded plugins declare and, while casting is on, the Cast sender script. */
export function resolveWebUiPolicy(): string {
	// Loaded plugins may contribute content sources (artwork CDNs, players).
	const directives = pluginRegistry.getCspDirectives();
	const castEnabled = serverConfig.cast.enabled;
	if (mergedWebUiPolicy?.directives === directives && mergedWebUiPolicy.castEnabled === castEnabled) return mergedWebUiPolicy.policy;

	const sources = castEnabled
		? { ...directives, "script-src": [...(directives["script-src"] ?? []), CAST_SENDER_SCRIPT_SOURCE] }
		: directives;
	mergedWebUiPolicy = { directives, castEnabled, policy: appendCspSources(serverConfig.security.webUiContentSecurityPolicy, sources) };

	return mergedWebUiPolicy.policy;
}

/** Applies one security policy to any response, including error responses built by `onError`. */
export function applySecurityHeaders(request: Request, set: SecurityHeaderSet): void {
	// Before the OPTIONS return: a preflight answer is still a response a crawler can see.
	set.headers[ROBOTS_TAG_HEADER] = ROBOTS_TAG_VALUE;
	if (request.method === "OPTIONS") return;

	const path = getNormalizedPathname(request);
	const isOpenApiUi = path === serverConfig.api.openapi.path;
	// Plugin UI bundles are embedded cross-origin by the host website; the
	// default `frame-ancestors 'none'` / `X-Frame-Options: DENY` would block them.
	const isPluginUi = isPluginUiPath(path);
	// The server-hosted SPA needs a policy that actually lets its own assets
	// load; every non-web path keeps the locked-down default.
	// Cheap path checks first: resolveWebDistRoot stats the disk, and API/plugin
	// requests (every HLS segment included) must not pay for it.
	const isWebUi = !(isPluginUi || isOpenApiUi || isWebApiPath(path)) && resolveWebDistRoot() !== null;

	set.headers["X-Content-Type-Options"] = serverConfig.security.contentTypeOptions;
	if (!isPluginUi) set.headers["X-Frame-Options"] = serverConfig.security.frameOptions;

	set.headers["Referrer-Policy"] = serverConfig.security.referrerPolicy;
	let contentSecurityPolicy = serverConfig.security.defaultContentSecurityPolicy;
	if (isPluginUi) contentSecurityPolicy = serverConfig.security.pluginUiContentSecurityPolicy;
	else if (isOpenApiUi) contentSecurityPolicy = serverConfig.security.openApiContentSecurityPolicy;
	else if (isWebUi) {
		contentSecurityPolicy = resolveWebUiPolicy();
	}

	set.headers["Content-Security-Policy"] = contentSecurityPolicy;
	set.headers["Permissions-Policy"] = serverConfig.security.permissionsPolicy;

	const hstsMaxAgeSeconds = serverConfig.security.hstsMaxAgeSeconds;
	if (isSecureRequest(request) && hstsMaxAgeSeconds > 0) set.headers["Strict-Transport-Security"] = `max-age=${hstsMaxAgeSeconds}`;

	const existingCacheControl = set.headers["Cache-Control"] ?? set.headers["cache-control"];
	const isImageResponse = request.method === "GET" && isImageAssetPath(path);
	const statusCode = Number(set.status);
	const isErrorResponse = isFiniteNumber(statusCode) && statusCode >= 400;

	if (isErrorResponse || !(existingCacheControl || isImageResponse)) {
		set.headers["Cache-Control"] = serverConfig.security.cacheControl;
	}
}
