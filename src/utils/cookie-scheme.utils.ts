import { env } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";
import { parseOriginUrl } from "@/utils/http.utils";

const SECURE_PREFIX = "__Secure-";
/** Better Auth's cookies: `better-auth.<name>`, with the `__Secure-` prefix when Better Auth marks them Secure. */
const AUTH_COOKIE_NAME = /^(?:__Secure-)?better-auth\./;

/**
 * How the cookies of one request are named. `internalSecure` is the form Better Auth reads and writes
 * (its `useSecureCookies`). `requestSecure` is the form this client can store: a browser keeps a
 * `__Secure-` cookie only when it was set over HTTPS.
 */
export interface CookieScheme {
	internalSecure: boolean;
	requestSecure: boolean;
}

export interface RequestSchemeInput {
	appSecure: "true" | "false" | undefined;
	url: string;
	forwardedProto: string | null;
	trustedProxyCount: number;
}

/**
 * Whether one request is served over HTTPS. `APP_SECURE` decides when it is set. Otherwise the
 * request URL decides, and `X-Forwarded-Proto` counts only behind a trusted proxy: the hop nearest
 * the server is the last entry. An unparseable URL — a host-less HTTP/1.0 request arrives in
 * origin form, with no scheme to read — is not HTTPS by itself and falls through to the forwarded check.
 */
export function resolveSecureRequest(input: RequestSchemeInput): boolean {
	if (input.appSecure !== undefined) return input.appSecure === "true";
	if (parseOriginUrl(input.url)?.protocol === "https:") return true;
	if (input.trustedProxyCount <= 0 || !input.forwardedProto) return false;

	const hops = input.forwardedProto.split(",");

	return hops.at(-1)?.trim().toLowerCase() === "https";
}

export interface SecureCookiesWarningInput {
	publicUrl: string | undefined;
	appSecure: "true" | "false" | undefined;
	trustedProxyCount: number;
}

/**
 * Whether startup should warn that the configured public URL is HTTPS while session
 * cookies would be issued without `Secure`. Behind a TLS-terminating proxy the server
 * sees plain HTTP, so without `APP_SECURE=true` (or a trusted proxy whose
 * `X-Forwarded-Proto` is honoured) the browser-visible HTTPS deployment silently gets
 * non-Secure cookies. An explicit `APP_SECURE=false` never issues Secure cookies, so
 * it warns even behind a trusted proxy.
 */
export function secureCookiesWarningNeeded(input: SecureCookiesWarningInput): boolean {
	if (!input.publicUrl) return false;
	if (parseOriginUrl(input.publicUrl)?.protocol !== "https:") return false;
	if (input.appSecure === "true") return false;
	if (input.appSecure === undefined && input.trustedProxyCount > 0) return false;

	return true;
}

export function isSecureRequest(request: Request): boolean {
	return resolveSecureRequest({
		appSecure: env.APP_SECURE,
		url: request.url,
		forwardedProto: request.headers.get("x-forwarded-proto"),
		trustedProxyCount: serverConfig.network.trustedProxyCount,
	});
}

export function cookieSchemeFor(request: Request): CookieScheme {
	return { internalSecure: serverConfig.auth.secureCookies, requestSecure: isSecureRequest(request) };
}

interface CookiePair {
	raw: string;
	name: string;
	value: string;
}

function splitPair(raw: string): CookiePair {
	const equals = raw.indexOf("=");
	if (equals === -1) return { raw, name: raw, value: "" };

	return { raw, name: raw.slice(0, equals), value: raw.slice(equals + 1) };
}

function stripSecurePrefix(name: string): string {
	return name.startsWith(SECURE_PREFIX) ? name.slice(SECURE_PREFIX.length) : name;
}

function withInternalName(base: string, internalSecure: boolean): string {
	return internalSecure ? `${SECURE_PREFIX}${base}` : base;
}

/**
 * Rewrites a request's `Cookie` header so Better Auth finds its cookies under its own names. A
 * cookie the browser cannot have sent from this scheme is never used: over HTTPS only the prefixed
 * name counts, so a plain cookie injected over HTTP cannot stand in for the session. Over HTTP the
 * plain name wins, and the prefixed one is used only when no plain one was sent.
 */
export function adaptRequestCookies(cookieHeader: string, scheme: CookieScheme): string {
	if (scheme.internalSecure === scheme.requestSecure) return cookieHeader;

	const pairs = cookieHeader
		.split(";")
		.map((part) => part.trim())
		.filter((part) => part !== "")
		.map((part) => splitPair(part));
	const candidates = new Map<string, { plain?: string; prefixed?: string }>();
	for (const pair of pairs) {
		if (!AUTH_COOKIE_NAME.test(pair.name)) continue;

		const base = stripSecurePrefix(pair.name);
		const slot = candidates.get(base) ?? {};
		if (pair.name.startsWith(SECURE_PREFIX)) slot.prefixed ??= pair.value;
		else slot.plain ??= pair.value;
		candidates.set(base, slot);
	}

	const out: string[] = [];
	const placed = new Set<string>();
	for (const pair of pairs) {
		if (!AUTH_COOKIE_NAME.test(pair.name)) {
			out.push(pair.raw);
			continue;
		}

		const base = stripSecurePrefix(pair.name);
		if (placed.has(base)) continue;
		placed.add(base);

		const slot = candidates.get(base);
		const value = scheme.requestSecure ? slot?.prefixed : (slot?.plain ?? slot?.prefixed);
		if (value === undefined) continue;
		out.push(`${withInternalName(base, scheme.internalSecure)}=${value}`);
	}

	return out.join("; ");
}

/**
 * Rewrites one `Set-Cookie` value into the form the client can store. Better Auth's cookies get the
 * name for this scheme, and `Secure` follows the scheme on every cookie. Other attributes stay as they are.
 */
export function adaptSetCookie(setCookie: string, scheme: CookieScheme): string {
	if (scheme.internalSecure === scheme.requestSecure) return setCookie;

	const [first = "", ...attributes] = setCookie.split(";");
	const pair = splitPair(first.trim());
	if (pair.raw === pair.name) return setCookie;

	const name = AUTH_COOKIE_NAME.test(pair.name) ? withInternalName(stripSecurePrefix(pair.name), scheme.requestSecure) : pair.name;
	const kept = attributes
		.map((attribute) => attribute.trim())
		.filter((attribute) => attribute !== "" && attribute.toLowerCase() !== "secure");
	if (scheme.requestSecure) kept.push("Secure");

	return [`${name}=${pair.value}`, ...kept].join("; ");
}
