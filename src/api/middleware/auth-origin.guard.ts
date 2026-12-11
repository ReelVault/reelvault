import { DomainError } from "@/utils/errors/domain.errors";
import { isOriginAllowed, isWebSocketOriginAllowed } from "@/utils/http/origin-trust.utils";

/**
 * Origin check for state-changing auth requests. Better Auth's own CSRF
 * middleware never runs because `auth.api.*` bypasses its HTTP router, leaving
 * SameSite alone as the defense; non-browser callers that omit Origin are
 * unaffected. Every auth route file applies this before registering routes, so
 * Origin-less cross-site form posts are refused.
 */
export function assertAuthRequestOrigin(request: Request): void {
	const method = request.method.toUpperCase();
	if (method === "GET" || method === "HEAD" || method === "OPTIONS") return;

	assertPresentOriginAllowed(request);
}

/**
 * Validates an Origin whenever one is present, including safe methods. Machine
 * API keys are bearer credentials (not ambient cookies), so a server-to-server
 * caller may omit Origin entirely; a browser that attaches one must still name
 * a trusted origin.
 */
export function assertPresentOriginAllowed(request: Request): void {
	const origin = request.headers.get("origin");
	if (origin && !isOriginAllowed(origin, undefined, request.url)) {
		throw new DomainError("forbidden", "Request origin is not allowed", { code: "auth.origin_denied" });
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
	if (crossSite || (origin && !isWebSocketOriginAllowed(request.url, origin))) {
		throw new DomainError("forbidden", "Request origin is not allowed", { code: "auth.origin_denied" });
	}
}
