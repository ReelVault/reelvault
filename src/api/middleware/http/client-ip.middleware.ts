import Elysia from "elysia";

import { CLIENT_IP_HEADER, resolveRequestClientIp } from "@/utils/http/client-ip.utils";

import { isExemptFromGlobalLimit } from "./rate-limit.middleware";

/**
 * Resolves the real client IP once per request and stamps it on the request
 * headers. `X-Forwarded-For` is honoured only up to `APP_TRUSTED_PROXY_COUNT`
 * hops, so a client cannot pick its own identity for rate limiting, audit
 * logs or Better Auth's login limiter by forging the header.
 *
 * Requests exempt from the global rate limit (`isExemptFromGlobalLimit`:
 * OPTIONS, health, images, plugin UI, playback segments, non-`/v1` GET/HEAD)
 * skip the resolve+set: no stamp reader runs for them, and the per-route
 * rate-limit macro re-resolves via `getRequestClientIp` when it needs an
 * address. The delete stays unconditional so a client-supplied stamp never
 * survives on any path.
 */
export const clientIpMiddleware = new Elysia({ name: "ClientIpMiddleware" })
	.onRequest(({ request, server }) => {
		request.headers.delete(CLIENT_IP_HEADER);
		if (isExemptFromGlobalLimit(request)) return;
		const clientIp = resolveRequestClientIp(request, server);
		if (clientIp) request.headers.set(CLIENT_IP_HEADER, clientIp);
	})
	.as("global");
