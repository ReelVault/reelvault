import { DomainError } from "@/utils/errors/domain.errors";
import { browserRequestUrl, isRequestOriginAllowed, isWebSocketOriginAllowed } from "@/utils/http/origin-trust.utils";

/**
 * Content types a cross-site HTML form can send without a CORS preflight. A
 * request without Origin carrying one of these is indistinguishable from a
 * cross-site form post, so it needs another proof that it came from JS/native
 * code (a non-simple request header or a same-origin/no-fetch-site marker).
 */
const FORM_SAFELISTED_CONTENT_TYPES = new Set(["application/x-www-form-urlencoded", "multipart/form-data", "text/plain"]);

/**
 * Headers a browser or a reverse proxy adds on its own. They say nothing about
 * the caller being able to set a custom header, so none of them counts as proof
 * against a cross-site form post.
 */
const CALLER_UNPROVEN_HEADERS = new Set([
	"accept",
	"accept-encoding",
	"accept-language",
	"cache-control",
	"connection",
	"content-language",
	"content-length",
	"content-type",
	"cookie",
	"dnt",
	"expect",
	"forwarded",
	"host",
	"origin",
	"pragma",
	"priority",
	"referer",
	"te",
	"trailer",
	"transfer-encoding",
	"true-client-ip",
	"upgrade",
	"user-agent",
	"via",
	"x-real-ip",
	"x-request-id",
]);

function contentMimeEssence(value: string): string {
	const semicolon = value.indexOf(";");
	const essence = semicolon === -1 ? value : value.slice(0, semicolon);

	return essence.trim().toLowerCase();
}

/** Whether the request carries evidence a simple cross-site HTML form cannot produce. */
function hasNonSimpleRequestHeader(request: Request): boolean {
	const contentType = request.headers.get("content-type");
	if (contentType !== null && !FORM_SAFELISTED_CONTENT_TYPES.has(contentMimeEssence(contentType))) return true;

	for (const name of request.headers.keys()) {
		const lower = name.toLowerCase();
		if (CALLER_UNPROVEN_HEADERS.has(lower)) continue;
		if (lower.startsWith("sec-") || lower.startsWith("proxy-") || lower.startsWith("x-forwarded-")) continue;
		if (lower === "cf-connecting-ip" || lower === "cf-ray" || lower === "cf-visitor" || lower === "cdn-loop") continue;

		return true;
	}

	return false;
}

/**
 * Origin check for state-changing auth requests. Better Auth's own CSRF
 * middleware never runs because `auth.api.*` bypasses its HTTP router, leaving
 * SameSite alone as the defense. A present Origin must be trusted. Without one,
 * a browser that reports cross-site is refused, and a request with neither
 * Origin nor a browser site marker must prove it can set a non-simple header
 * (JSON content type, `x-requested-with`, `x-client-shell`, …) so a cross-site
 * HTML form cannot log a victim into an attacker's account. Native SDK clients
 * send JSON and/or a custom shell header, so they stay unaffected.
 */
export function assertAuthRequestOrigin(request: Request): void {
	const method = request.method.toUpperCase();
	if (method === "GET" || method === "HEAD" || method === "OPTIONS") return;

	if (request.headers.has("origin")) {
		assertPresentOriginAllowed(request);

		return;
	}

	const secFetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
	if (secFetchSite === "cross-site") throw originDenied();
	if (request.headers.has("sec-fetch-site") && secFetchSite !== "same-origin" && secFetchSite !== "none") {
		if (!hasNonSimpleRequestHeader(request)) throw originDenied();

		return;
	}
	if (secFetchSite === "same-origin" || secFetchSite === "none") return;
	if (!hasNonSimpleRequestHeader(request)) throw originDenied();
}

function originDenied(): DomainError {
	return new DomainError("forbidden", "Request origin is not allowed", { code: "auth.origin_denied" });
}

/**
 * Validates an Origin whenever one is present, including safe methods. Machine
 * API keys are bearer credentials (not ambient cookies), so a server-to-server
 * caller may omit Origin entirely; a browser that attaches one must still name
 * a trusted origin.
 */
export function assertPresentOriginAllowed(request: Request): void {
	const origin = request.headers.get("origin");
	if (origin && !isRequestOriginAllowed(request)) {
		throw originDenied();
	}
}

/**
 * Origin check for the WebSocket upgrade, where the request is a GET and
 * {@link assertAuthRequestOrigin} therefore opts out. Browsers always send an
 * Origin on an upgrade and mark its site relation, so a request without one is
 * a native client with no ambient cookie to steal. A present origin must name
 * this host (or its website/API sibling) or be explicitly configured; the broad
 * CORS suffix trust is deliberately not used here.
 */
export function assertWebSocketRequestOrigin(request: Request): void {
	const origin = request.headers.get("origin");
	const crossSite = request.headers.get("sec-fetch-site") === "cross-site";
	if (crossSite || (origin && !isWebSocketOriginAllowed(browserRequestUrl(request), origin))) {
		throw new DomainError("forbidden", "Request origin is not allowed", { code: "auth.origin_denied" });
	}
}
