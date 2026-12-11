import { Elysia } from "elysia";
import { isCastStreamPath } from "@/api/utils/route-classification.utils";
import { getNormalizedPathname } from "@/utils/http/http.utils";
import { isOriginAllowed } from "@/utils/http/origin-trust.utils";

/**
 * `Access-Control-Allow-Credentials` for trusted origins — except cast streams.
 *
 * `@elysiajs/cors` can only set credentials statically, for every path. Cast-stream paths reflect
 * any receiver origin (the signed link in the path is their credential, and the routes ignore
 * cookies), so they must answer without credentials: a browser then lets the receiver read the
 * response but attaches no ambient credentials to it. This hook runs before the CORS plugin —
 * whose `onRequest` short-circuits preflight — and decides the header per request, so the plugin
 * itself stays credential-free and still owns the reflected origin, methods and headers.
 */
export const corsCredentialsMiddleware = new Elysia({ name: "CorsCredentials" })
	.onRequest(({ request, set }) => {
		if (isCastStreamPath(getNormalizedPathname(request))) return;

		if (isOriginAllowed(request.headers.get("origin"), undefined, request.url)) {
			set.headers["access-control-allow-credentials"] = "true";
		}
	})
	.as("global");
