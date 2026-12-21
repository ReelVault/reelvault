import { isIP } from "node:net";

import { env } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";

import { isValidCookieDomain } from "./cookie-domain.validator";
import { parseOriginUrl } from "./http.utils";
import { isLoopbackHost, isOriginAllowed } from "./origin-trust.utils";

const RAW_IPV4_PATTERN = /^(\d{1,3}\.){3}\d{1,3}$/;
const COOKIE_DOMAIN_REGEX = /;\s*domain=/i;

/** A hostname without its port: accepts a URL hostname or a raw `Host` header. */
function bareHostname(host: string): string {
	const value = host.trim().toLowerCase();
	if (value.startsWith("[")) {
		const end = value.indexOf("]");

		return end === -1 ? value : value.slice(0, end + 1);
	}
	const colon = value.indexOf(":");

	return colon === -1 ? value : value.slice(0, colon);
}

/**
 * The deepest hostname suffix shared by the Origin host and the host the browser
 * actually addressed, or undefined when they share nothing below the top level.
 * A Domain attribute is only honoured when it is a suffix of the request host, so
 * `.app.rv.lan` set by `api.rv.lan` (the old behaviour: Domain was the Origin host
 * itself) was dropped by the browser. The shared suffix is the only domain valid
 * for both sides. IP hosts cannot carry a Domain attribute at all.
 */
function sharedHostSuffix(originHost: string, requestHost: string): string | undefined {
	const origin = bareHostname(originHost);
	const request = bareHostname(requestHost);
	if (isIP(origin) || isIP(request)) return undefined;

	const originLabels = origin.split(".");
	const requestLabels = request.split(".");
	let shared = 0;
	while (
		shared < originLabels.length &&
		shared < requestLabels.length &&
		originLabels.at(-(1 + shared)) === requestLabels.at(-(1 + shared))
	) {
		shared++;
	}
	// One label is a bare TLD (or a single-label LAN name): never a cookie domain.
	if (shared < 2) return undefined;

	return requestLabels.slice(requestLabels.length - shared).join(".");
}

export function rewriteCookieDomain(response: Response, origin: string | null | undefined, requestHost?: string | null): Response {
	// Cookies stay host-only by default. A Domain attribute is appended only
	// when APP_COOKIE_DOMAIN is set or the admin opt-in
	// `network.shareCookiesAcrossSubdomains` is on (see getCookieDomainFromOrigin).
	const domain = getCookieDomainFromOrigin(origin, requestHost);
	if (!(domain && isValidCookieDomain(domain))) return response;

	const setCookies = response.headers.getSetCookie();
	if (setCookies.length === 0) return response;

	const newHeaders = new Headers(response.headers);
	newHeaders.delete("set-cookie");
	for (const cookie of setCookies) {
		// Only add Domain if one isn't already present.
		const hasDomain = COOKIE_DOMAIN_REGEX.test(cookie);
		newHeaders.append("set-cookie", hasDomain ? cookie : `${cookie}; Domain=${domain}`);
	}

	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers: newHeaders,
	});
}

/**
 * Derives the correct `Domain` attribute value for a Set-Cookie header based
 * on the browser `Origin` request header.
 *
 * **Why opt-in:** When the API lives on `api.rv.lan` and the frontend on `rv.lan`,
 * a cookie set without a `Domain` attribute is scoped to `api.rv.lan` only.
 * By setting `Domain=.rv.lan` the cookie is shared with `rv.lan` and all other
 * subdomains — but that also lets any sibling subdomain plant (toss) a cookie
 * for the parent domain, so sharing happens only when an administrator asks
 * for it, never automatically.
 *
 * The domain is set only when sharing is enabled (`network.shareCookiesAcrossSubdomains`
 * or `APP_COOKIE_DOMAIN`) and the origin is **allowed** (trusted local network,
 * `APP_PUBLIC_URL`, `APP_ALLOWED_ORIGINS`, or `network.allowedOrigins` from the
 * admin panel / system settings store). Untrusted origins never receive a
 * domain-scoped cookie. The value is the deepest suffix shared by the origin host
 * and `requestHost` (the host the browser addressed), because a browser drops a
 * Domain that is not a suffix of the request host.
 *
 * `APP_COOKIE_DOMAIN` (if set) acts as an explicit override that skips all checks.
 *
 * | Origin                        | Request host  | Returns          |
 * |-------------------------------|---------------|------------------|
 * | `https://rv.lan`              | `rv.lan`      | `.rv.lan`        |
 * | `https://app.rv.lan`          | `api.rv.lan`  | `.rv.lan`        |
 * | `https://rv.domena.pl`        | `api.rv.domena.pl` | `.rv.domena.pl` |
 * | `https://app.example.com`     | `api.example.com` | `.example.com` |
 * | `http://192.168.0.42:3000`    | `192.168.0.42`| `undefined`      |
 * | `http://localhost:3000`       | `localhost`   | `undefined`      |
 * | `https://evil.com`            | `api.rv.lan`  | `undefined`      |
 *
 * Raw IPs and `localhost` return `undefined` because browsers treat cookies as
 * port-independent for the same hostname, so cross-port sharing already works.
 * With neither opt-in set, every origin returns `undefined` and cookies stay host-only.
 */
export function getCookieDomainFromOrigin(origin: string | null | undefined, requestHost?: string | null): string | undefined {
	// Explicit env override always wins — skips all dynamic checks, but malformed values are refused.
	if (env.APP_COOKIE_DOMAIN) {
		return isValidCookieDomain(env.APP_COOKIE_DOMAIN) ? env.APP_COOKIE_DOMAIN : undefined;
	}

	// Subdomain sharing is opt-in: host-only cookies are the default.
	if (!serverConfig.network.shareCookiesAcrossSubdomains) return undefined;

	if (!origin) return undefined;

	const parsed = parseOriginUrl(origin);
	if (!parsed) return undefined;

	// Evaluate the origin against the URL the request was sent to, not in a
	// vacuum: a same-origin request on a LAN name is trusted by the self-origin
	// rule even while `trustLocalNetworks` is off, and the cookie decision must
	// match what CORS accepts. The Host header carries the authority; the
	// Origin's scheme is the one the browser is on.
	const requestUrl = requestHost ? `${parsed.protocol}//${requestHost}` : undefined;
	// Only set a shared cookie domain for origins that are actually trusted.
	// isOriginAllowed reads network.allowedOrigins from the system settings store
	// (admin panel) at call time, so changes take effect without a server restart.
	if (!isOriginAllowed(origin, undefined, requestUrl)) return undefined;

	const { hostname } = parsed;

	// localhost / loopback — port-independent cookies already work
	if (isLoopbackHost(hostname)) {
		return undefined;
	}

	// Raw IPv4 address — same logic (port-independent, no domain attr needed)
	if (RAW_IPV4_PATTERN.test(hostname)) return undefined;

	// No request host to validate against (non-HTTP caller): keep the Origin host,
	// which is what a same-host deployment needs.
	if (!requestHost) return `.${hostname}`;

	const shared = sharedHostSuffix(hostname, requestHost);
	if (!shared) return undefined;

	return `.${shared}`;
}
