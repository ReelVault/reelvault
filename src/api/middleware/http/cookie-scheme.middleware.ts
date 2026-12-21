import Elysia from "elysia";

import { stashAdaptedAuthPieces } from "@/api/middleware/auth/auth-cookies.utils";
import { isPublicGetRequest } from "@/api/utils/route-classification.utils";
import { adaptRequestCookiesDetailed, adaptSetCookie, type CookieScheme, cookieSchemeFor } from "@/utils/http/cookie-scheme.utils";

/** A copy of the response whose `Set-Cookie` values are rewritten for the request's scheme. */
function withSchemeSetCookies(response: Response, scheme: CookieScheme): Response {
	const headers = new Headers(response.headers);
	headers.delete("set-cookie");
	for (const setCookie of response.headers.getSetCookie()) headers.append("set-cookie", adaptSetCookie(setCookie, scheme));

	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** One scheme per request: the response hook reuses what the request hook already computed. The entry dies with the Request. */
const schemeByRequest = new WeakMap<Request, CookieScheme>();

function schemeFor(request: Request): CookieScheme {
	const memoized = schemeByRequest.get(request);
	if (memoized) return memoized;

	const scheme = cookieSchemeFor(request);
	schemeByRequest.set(request, scheme);

	return scheme;
}

/**
 * Gives each client the cookies its scheme can store. Better Auth runs with the `__Secure-` names
 * and the `Secure` flag (server.constants.ts). A browser keeps such a cookie only over HTTPS, so a
 * request over plain HTTP (a LAN address) reads the unprefixed session cookie and gets it back without
 * `Secure`. A request over HTTPS keeps the prefixed cookie with `Secure`.
 *
 * Runs first, so every later hook and handler reads the cookie header in the form Better Auth expects.
 * Public GETs are the exception: their handlers never read the Cookie header and the auth derive
 * answers them anonymously without credentials, so the scan below is skipped for them (image grids
 * send the session cookie on dozens of requests per page view). Their responses still get the
 * `Set-Cookie` rewriting in `onAfterHandle`.
 * It rewrites Response values only: cookies Elysia writes through `set.cookie` are serialized after
 * this hook, so their flag is decided in the route (profiles.routes.ts).
 */
export const cookieSchemeMiddleware = new Elysia({ name: "CookieScheme" })
	.onRequest(({ request }) => {
		if (isPublicGetRequest(request)) return;

		const cookie = request.headers.get("cookie");
		if (!cookie) return;

		const adaptedCookies = adaptRequestCookiesDetailed(cookie, schemeFor(request));
		// The scan already collected the auth pieces; stash them keyed by this request so the
		// auth derive decodes them instead of scanning the rewritten header again. Decoding
		// itself still happens only in the derive, past its public-GET skip.
		if (adaptedCookies.scanned) stashAdaptedAuthPieces(request, adaptedCookies);
		const adapted = adaptedCookies.adapted;
		if (adapted === cookie) return;

		if (adapted) request.headers.set("cookie", adapted);
		else request.headers.delete("cookie");
	})
	.onAfterHandle(({ request, responseValue }) => {
		if (!(responseValue instanceof Response && responseValue.headers.has("set-cookie"))) return responseValue;

		return withSchemeSetCookies(responseValue, schemeFor(request));
	})
	.as("global");
