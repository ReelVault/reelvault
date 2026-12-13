import Elysia from "elysia";
import { stashAdaptedAuthPieces } from "@/api/middleware/auth/auth-cookies.utils";
import { adaptRequestCookiesDetailed, adaptSetCookie, type CookieScheme, cookieSchemeFor } from "@/utils/http/cookie-scheme.utils";

/** A copy of the response whose `Set-Cookie` values are rewritten for the request's scheme. */
function withSchemeSetCookies(response: Response, scheme: CookieScheme): Response {
	const headers = new Headers(response.headers);
	headers.delete("set-cookie");
	for (const setCookie of response.headers.getSetCookie()) headers.append("set-cookie", adaptSetCookie(setCookie, scheme));

	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * Gives each client the cookies its scheme can store. Better Auth runs with the `__Secure-` names
 * and the `Secure` flag (server.constants.ts). A browser keeps such a cookie only over HTTPS, so a
 * request over plain HTTP (a LAN address) reads the unprefixed session cookie and gets it back without
 * `Secure`. A request over HTTPS keeps the prefixed cookie with `Secure`.
 *
 * Runs first, so every later hook and handler reads the cookie header in the form Better Auth expects.
 * It rewrites Response values only: cookies Elysia writes through `set.cookie` are serialized after
 * this hook, so their flag is decided in the route (profiles.routes.ts).
 */
export const cookieSchemeMiddleware = new Elysia({ name: "CookieScheme" })
	.onRequest(({ request }) => {
		const cookie = request.headers.get("cookie");
		if (!cookie) return;

		const adaptedCookies = adaptRequestCookiesDetailed(cookie, cookieSchemeFor(request));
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

		return withSchemeSetCookies(responseValue, cookieSchemeFor(request));
	})
	.as("global");
