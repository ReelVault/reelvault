import { Elysia } from "elysia";

import { isPluginUiAssetPath } from "@/api/utils/route-classification.utils";
import { getNormalizedPathname } from "@/utils/http/http.utils";
import { isRequestOriginAllowed } from "@/utils/http/origin-trust.utils";

/**
 * Public plugin UI bundles answer a preflight from any origin with `*` and no
 * credentials, matching the wildcard `Access-Control-Allow-Origin` their GET
 * response already carries. Trusted origins keep the normal CORS answer, which
 * reflects their origin and can carry credentials; the manifest is not an asset
 * path and stays on the normal origin-gated CORS path.
 */
export const pluginUiCorsMiddleware = new Elysia({ name: "PluginUiCors" })
	.onRequest(({ request }) => {
		if (request.method !== "OPTIONS") return;
		if (!isPluginUiAssetPath(getNormalizedPathname(request)) || isRequestOriginAllowed(request)) return;

		const headers = new Headers({
			"access-control-allow-origin": "*",
			"access-control-allow-methods": "GET, HEAD, OPTIONS",
		});
		const requestedHeaders = request.headers.get("access-control-request-headers");
		if (requestedHeaders) {
			headers.set("access-control-allow-headers", requestedHeaders);
			headers.set("vary", "Access-Control-Request-Headers");
		}

		return new Response(null, { status: 204, headers });
	})
	.as("global");
