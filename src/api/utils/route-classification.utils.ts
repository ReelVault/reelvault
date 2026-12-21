import { serverConstants } from "@/config/server/server.constants";
import { getNormalizedPathname, getSearchParams } from "@/utils/http/http.utils";

/**
 * Single source of route-shape classification shared by auth, rate-limit and
 * security middleware — a new public prefix gets added here once, not once per
 * middleware (they must stay in sync; see AGENTS.md auth exemptions).
 *
 * All classifiers take the already-extracted pathname (`getPathname`), so a
 * request parses its URL once instead of once per classifier.
 */

export function isImageAssetPath(pathname: string): boolean {
	return pathname.startsWith(serverConstants.security.imageRoutePrefix);
}

/** The immutable asset bundle of the SPA served by the server itself. */
export function isWebAssetPath(pathname: string): boolean {
	return pathname.startsWith(serverConstants.security.webAssetRoutePrefix);
}

export function isPluginUiPath(pathname: string): boolean {
	return pathname.startsWith(serverConstants.security.pluginUiRoutePrefix);
}

/** The plugin UI manifest: role-filtered, so it stays behind authentication. */
export function isPluginUiManifestPath(pathname: string): boolean {
	return pathname === `${serverConstants.security.pluginUiRoutePrefix}manifest`;
}

/** Static plugin UI assets: public bundles imported cross-origin without credentials. */
export function isPluginUiAssetPath(pathname: string): boolean {
	return isPluginUiPath(pathname) && !isPluginUiManifestPath(pathname);
}

/** `/playback-sessions/:sessionId/cast/:link/playlist` and `/segments/:segment`. */
const CAST_STREAM_PATH = /^\/v1\/playback-sessions\/[^/]+\/cast\/[^/]+\/(?:playlist|segments\/[^/]+)$/;

/**
 * The HLS routes a cast receiver plays (`/playback-sessions/:sessionId/cast/:link/...`). The link in the path is their only
 * credential, so they are the one place a browser origin that is not the web UI's own (the receiver's) may read the response.
 */
export function isCastStreamPath(pathname: string): boolean {
	return CAST_STREAM_PATH.test(pathname);
}

/** The health probes, which are exempt from the global rate limit. */
export function isHealthPath(pathname: string): boolean {
	return pathname === "/v1/health" || pathname.startsWith("/v1/health/");
}

/**
 * GET endpoints that carry no per-user data and need no session verification.
 * `/v1/health/live` and `/v1/health/ready` are deliberately absent: like the
 * health summary they resolve the caller, so an administrator gets host
 * details and everyone else the redacted public result. A credential-less
 * probe still answers anonymously without a session lookup.
 */
const publicV1GetPaths: ReadonlySet<string> = new Set(["/v1/server", "/v1/server/capabilities", "/v1/announcement"]);

export function isPublicV1GetPath(pathname: string): boolean {
	return publicV1GetPaths.has(pathname);
}

/**
 * `/v1/health` serves cached diagnostics anonymously, but `?fresh=...` runs
 * synchronous I/O probes and is reserved for admins, so that spelling stays
 * authenticated. Both trailing-slash forms reach the same route.
 */
export function isHealthSummaryPath(pathname: string): boolean {
	return pathname === "/v1/health" || pathname === "/v1/health/";
}

export function isPublicHealthSummaryPath(pathname: string, freshRequested: boolean): boolean {
	if (freshRequested) return false;

	return isHealthSummaryPath(pathname);
}

/**
 * GET (and HEAD, its body-less form) requests whose handlers need no session:
 * image assets, the public v1 reads, the cached health summary, web assets and
 * plugin UI assets (not its role-filtered manifest). Shared by the auth
 * derive's anonymous verdict and the cookie-scheme middleware's skip, so the
 * two never drift apart.
 */
export function isPublicGetRequest(request: Request): boolean {
	if (request.method !== "GET" && request.method !== "HEAD") return false;

	const path = getNormalizedPathname(request);
	if (isImageAssetPath(path)) return true;

	// Health probes, first-run state and capability flags are the same for
	// everyone. Skipping session verification keeps orchestrator probes cheap.
	if (isPublicV1GetPath(path)) return true;

	// `?fresh=` triggers admin-only I/O probes; only the cached health summary
	// is public. Parse the URL here, on the rare health path, not per request.
	if (isHealthSummaryPath(path) && isPublicHealthSummaryPath(path, getSearchParams(request.url).has("fresh"))) {
		return true;
	}

	// The SPA's own asset bundle: a page load pulls dozens of hashed chunks,
	// and they carry no user data — the session lookup they would trigger is
	// pure overhead on every one of them.
	if (isWebAssetPath(path)) return true;

	// Plugin UI assets are static bundle files (secret-free) imported cross-origin
	// as ESM modules — browsers omit credentials on those requests. The manifest
	// stays authenticated (it is role-filtered), as do plugin API routes.
	return isPluginUiAssetPath(path);
}

/** The HLS segment route: a player fetches many segments per second, so it is exempt from the global limit. */
export function isPlaybackSegmentPath(pathname: string): boolean {
	return pathname.startsWith("/v1/playback-sessions/") && pathname.includes("/segments/");
}

/** Paths under the versioned API router. */
export function isV1Path(pathname: string): boolean {
	return pathname.startsWith("/v1/");
}

/**
 * Prefixes owned by the API router and the API docs. The web static plugin
 * yields on these so unknown API & docs paths keep the JSON 404 envelope.
 */
export function isWebApiPath(pathname: string): boolean {
	return pathname === "/v1" || pathname.startsWith("/v1/") || pathname === "/openapi" || pathname.startsWith("/openapi/");
}
