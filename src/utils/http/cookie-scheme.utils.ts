import { env } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";

import { parseOriginUrl } from "./http.utils";

const SECURE_PREFIX = "__Secure-";
/** Better Auth's cookies: `better-auth.<name>`, with the `__Secure-` prefix when Better Auth marks them Secure. */
const AUTH_COOKIE_NAME = /^(?:__Secure-)?better-auth\./;
const AUTH_COOKIE_PREFIX = "better-auth.";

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

/** Whether `[start, end)` spells `expected` in ASCII, ignoring case. */
function matchesAsciiCaseInsensitive(value: string, start: number, end: number, expected: string): boolean {
	if (end - start !== expected.length) return false;

	for (let index = 0; index < expected.length; index++) {
		const code = value.charCodeAt(start + index);
		const lower = code >= 65 && code <= 90 ? code + 32 : code;
		if (lower !== expected.charCodeAt(index)) return false;
	}

	return true;
}

const HTTP_SCHEME = "http";
const HTTPS_SCHEME = "https";

/**
 * Whether a URL string starts with the `https:` scheme, case-insensitively, by char code.
 * Request URLs are absolute (an origin-form URL has no scheme prefix and falls through),
 * so this replaces a full URL parse on the per-request path.
 */
function hasHttpsScheme(url: string): boolean {
	if (url.length < 6) return false;

	return url.charCodeAt(5) === 58 /* : */ && matchesAsciiCaseInsensitive(url, 0, 5, HTTPS_SCHEME);
}

/** Whether a URL string starts with the plain `http:` scheme, case-insensitively, by char code. */
function hasHttpScheme(url: string): boolean {
	return url.length >= 5 && url.charCodeAt(4) === 58 /* : */ && matchesAsciiCaseInsensitive(url, 0, 4, HTTP_SCHEME);
}

/**
 * Whether the hop nearest the server in `X-Forwarded-Proto` is `https`: only a
 * trusted proxy's entry counts, and it is the last one.
 */
export function isForwardedHttps(forwardedProto: string | null): boolean {
	if (!forwardedProto) return false;

	// Scan to the last comma instead of splitting the whole header; the
	// segment edges are trimmed in place.
	const hopStart = forwardedProto.lastIndexOf(",") + 1;
	const start = trimmedStart(forwardedProto, hopStart, forwardedProto.length);
	const end = trimmedEnd(forwardedProto, start, forwardedProto.length);

	return matchesAsciiCaseInsensitive(forwardedProto, start, end, HTTPS_SCHEME);
}

/**
 * Whether one request is served over HTTPS. The request URL's scheme decides,
 * and `X-Forwarded-Proto` counts only behind a trusted proxy.
 *
 * `APP_SECURE=true` is a ceiling, not an override: it forces Secure while the
 * scheme is unknown (a host-less HTTP/1.0 request arrives in origin form) and on
 * HTTPS, but never on a request that is plainly HTTP without a forwarded HTTPS
 * hop - otherwise a LAN HTTP request in a mixed HTTPS/WAN + HTTP/LAN deployment
 * gets `__Secure-` cookies the browser drops, breaking login. An explicit
 * `APP_SECURE=false` still disables Secure everywhere.
 */
export function resolveSecureRequest(input: RequestSchemeInput): boolean {
	if (input.appSecure === "false") return false;
	if (hasHttpsScheme(input.url)) return true;
	if (input.trustedProxyCount > 0 && isForwardedHttps(input.forwardedProto)) return true;
	if (input.appSecure === "true") return !hasHttpScheme(input.url);

	return false;
}

export interface SecureCookiesWarningInput {
	publicUrl: string | undefined;
	appSecure: "true" | "false" | undefined;
	trustedProxyCount: number;
}

/**
 * Whether startup should warn about the Secure-cookie configuration:
 * - an explicit `APP_SECURE=false` never issues Secure cookies, so it warns
 *   whenever the deployment could be HTTPS (a trusted proxy or an https public URL);
 * - `APP_SECURE=true` without a trusted proxy only forces Secure while the
 *   request scheme is unknown; plain-HTTP clients get non-Secure cookies, so the
 *   proxy count is the better configuration;
 * - an https public URL with no Secure configuration and no trusted proxy means
 *   the browser-visible HTTPS deployment silently gets non-Secure cookies.
 */
export function secureCookiesWarningNeeded(input: SecureCookiesWarningInput): boolean {
	if (input.appSecure === "false")
		return input.trustedProxyCount > 0 || (input.publicUrl !== undefined && parseOriginUrl(input.publicUrl)?.protocol === "https:");
	if (input.appSecure === "true") return input.trustedProxyCount === 0;
	if (!input.publicUrl) return false;
	if (parseOriginUrl(input.publicUrl)?.protocol !== "https:") return false;
	if (input.trustedProxyCount > 0) return false;

	return true;
}

export function isSecureRequest(request: Request): boolean {
	const appSecure = env.APP_SECURE;
	const trustedProxyCount = serverConfig.network.trustedProxyCount;
	// The forwarded scheme is read only when it can change the verdict: an
	// explicit false, an HTTPS URL or no trusted proxy never consults it.
	const readForwardedProto = appSecure !== "false" && !hasHttpsScheme(request.url) && trustedProxyCount > 0;

	return resolveSecureRequest({
		appSecure,
		url: request.url,
		forwardedProto: readForwardedProto ? request.headers.get("x-forwarded-proto") : null,
		trustedProxyCount,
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

// The ECMAScript trim set, as char codes: the scan trims each segment's edges
// in place instead of slicing a trimmed copy of every segment.
function isTrimSpace(code: number): boolean {
	if (code === 32 || (code >= 9 && code <= 13)) return true;
	if (code < 160) return false;

	return (
		code === 160 ||
		code === 5760 ||
		(code >= 8192 && code <= 8202) ||
		code === 8232 ||
		code === 8233 ||
		code === 8239 ||
		code === 8287 ||
		code === 12288 ||
		code === 65279
	);
}

function trimmedStart(value: string, start: number, end: number): number {
	let index = start;
	while (index < end && isTrimSpace(value.charCodeAt(index))) index++;

	return index;
}

function trimmedEnd(value: string, start: number, end: number): number {
	let index = end;
	while (index > start && isTrimSpace(value.charCodeAt(index - 1))) index--;

	return index;
}

interface AdaptRequestCookiesState {
	out: string[];
	bases: string[];
	plainValues: Array<string | undefined>;
	prefixedValues: Array<string | undefined>;
	outputIndexes: number[];
	/** Raw profile-cookie values collected from passthrough segments; `undefined` until found. */
	profileValue: string | undefined;
	unlockValue: string | undefined;
	hostCandidates: AdaptedSessionCandidate[] | undefined;
}

/**
 * Where the base name of the segment `[start, nameEnd)` starts when it is a
 * Better Auth cookie (`better-auth.*`, optionally `__Secure-` prefixed), or
 * -1 when it is not. A prefixed base starts past the prefix, so for auth
 * cookies `authStart > start` means the prefixed form.
 */
function authBaseStart(value: string, start: number, nameEnd: number): number {
	const prefixed = value.startsWith(SECURE_PREFIX, start);
	const baseStart = prefixed ? start + SECURE_PREFIX.length : start;
	if (baseStart + AUTH_COOKIE_PREFIX.length > nameEnd) return -1;

	return value.startsWith(AUTH_COOKIE_PREFIX, baseStart) ? baseStart : -1;
}

/** Keeps the first plain and first prefixed value per base and reserves its output slot on first sight. */
function recordAuthCookie(state: AdaptRequestCookiesState, base: string, prefixed: boolean, value: string): void {
	let candidate = state.bases.indexOf(base);
	if (candidate === -1) {
		candidate = state.bases.length;
		state.bases.push(base);
		state.plainValues.push(undefined);
		state.prefixedValues.push(undefined);
		state.outputIndexes.push(state.out.length);
		state.out.push("");
	}

	if (prefixed) state.prefixedValues[candidate] ??= value;
	else state.plainValues[candidate] ??= value;
}

/** The cookies the auth derive reads from the adapted header, as raw slices of its segments. */
const CURRENT_PROFILE_ID_COOKIE = "current_profile_id";
const PROFILE_UNLOCK_COOKIE = "profile_unlock";
const SESSION_TOKEN_BASE = "better-auth.session_token";
const HOST_SESSION_TOKEN_COOKIE = "__Host-better-auth.session_token";

/** Collects the auth pieces of one passthrough segment (already pushed to `state.out`) into the scan state. */
function collectPassthroughPieces(state: AdaptRequestCookiesState, cookieHeader: string, start: number, equals: number, end: number): void {
	if (equals - start === HOST_SESSION_TOKEN_COOKIE.length && cookieHeader.startsWith(HOST_SESSION_TOKEN_COOKIE, start)) {
		state.hostCandidates ??= [];
		state.hostCandidates.push({ outputIndex: state.out.length - 1, rawValue: cookieHeader.slice(equals + 1, end) });
	}
	if ((state.profileValue === undefined || state.unlockValue === undefined) && equals - start >= PROFILE_UNLOCK_COOKIE.length) {
		let keyEnd = equals;
		while (keyEnd > start) {
			const code = cookieHeader.charCodeAt(keyEnd - 1);
			if (code !== 32 && code !== 9) break;
			keyEnd--;
		}
		const keyLength = keyEnd - start;
		if (
			state.profileValue === undefined &&
			keyLength === CURRENT_PROFILE_ID_COOKIE.length &&
			cookieHeader.startsWith(CURRENT_PROFILE_ID_COOKIE, start)
		) {
			state.profileValue = cookieHeader.slice(equals + 1, end);
		} else if (
			state.unlockValue === undefined &&
			keyLength === PROFILE_UNLOCK_COOKIE.length &&
			cookieHeader.startsWith(PROFILE_UNLOCK_COOKIE, start)
		) {
			state.unlockValue = cookieHeader.slice(equals + 1, end);
		}
	}
}

/** One session-token cookie in adapted order: where its segment sits, and its raw (untrimmed) value. */
export interface AdaptedSessionCandidate {
	outputIndex: number;
	rawValue: string;
}

const NO_SESSION_CANDIDATES: readonly AdaptedSessionCandidate[] = [];

/** Fills each reserved slot with its scheme's value, splicing out slots with none (reverse order keeps pending indexes valid). Returns the joined header and the session candidates in adapted order. */
function finishAdaptedCookies(
	state: AdaptRequestCookiesState,
	scheme: CookieScheme,
): { adapted: string; sessionCandidates: readonly AdaptedSessionCandidate[] } {
	let sessionCandidate: AdaptedSessionCandidate | undefined;
	for (let index = state.bases.length - 1; index >= 0; index--) {
		const outputIndex = state.outputIndexes[index];
		const base = state.bases[index];
		if (outputIndex === undefined || base === undefined) continue;

		const value = scheme.requestSecure ? state.prefixedValues[index] : (state.plainValues[index] ?? state.prefixedValues[index]);
		if (value === undefined) state.out.splice(outputIndex, 1);
		else {
			state.out[outputIndex] = `${withInternalName(base, scheme.internalSecure)}=${value}`;
			if (base === SESSION_TOKEN_BASE) sessionCandidate = { outputIndex, rawValue: value };
		}
	}

	let sessionCandidates: readonly AdaptedSessionCandidate[];
	if (sessionCandidate === undefined) sessionCandidates = state.hostCandidates ?? NO_SESSION_CANDIDATES;
	else if (state.hostCandidates === undefined) sessionCandidates = [sessionCandidate];
	else {
		const merged = [...state.hostCandidates, sessionCandidate];
		merged.sort((a, b) => a.outputIndex - b.outputIndex);
		sessionCandidates = merged;
	}

	return { adapted: state.out.join("; "), sessionCandidates };
}

/**
 * The adapted header plus the raw values the auth derive reads from it, collected during the
 * adaptation scan so the derive never scans the header a second time. `scanned` is false on a
 * scheme match, when the header was left untouched and nothing was collected. Values are the
 * adapted segments' value slices, still to be trimmed and decoded by the derive's extractor;
 * `undefined` means the cookie is absent from the adapted header (an empty slice is present).
 */
export interface AdaptedRequestCookies {
	adapted: string;
	scanned: boolean;
	profileValue: string | undefined;
	unlockValue: string | undefined;
	/** Session-token candidates in adapted order, empty ones included; the consumer skips empties. */
	sessionCandidates: readonly AdaptedSessionCandidate[];
}

/**
 * Rewrites a request's `Cookie` header so Better Auth finds its cookies under its own names. A
 * cookie the browser cannot have sent from this scheme is never used: over HTTPS only the prefixed
 * name counts, so a plain cookie injected over HTTP cannot stand in for the session. Over HTTP the
 * plain name wins, and the prefixed one is used only when no plain one was sent.
 *
 * On a mismatch the same scan also collects the raw cookie values the auth derive reads from the
 * adapted header (the profile cookies from their passthrough segments, the session-token
 * candidates from the chosen auth slot and any `__Host-` passthrough), in adapted order, so the
 * derive never scans the rewritten header a second time. A dropped slot contributes no candidate.
 */
export function adaptRequestCookiesDetailed(cookieHeader: string, scheme: CookieScheme): AdaptedRequestCookies {
	if (scheme.internalSecure === scheme.requestSecure) {
		return {
			adapted: cookieHeader,
			scanned: false,
			profileValue: undefined,
			unlockValue: undefined,
			sessionCandidates: NO_SESSION_CANDIDATES,
		};
	}

	// One scan over the `;` segments (every `;` separates, exactly as the old
	// `split(";")` did). Non-auth segments go to the output verbatim; for each
	// auth base only the first plain and first prefixed value are kept, in
	// small parallel arrays, and its output slot is filled after the scan,
	// when both forms have been seen. A slot whose chosen value is undefined
	// (a plain-only cookie over HTTPS) is spliced out again.
	const state: AdaptRequestCookiesState = {
		out: [],
		bases: [],
		plainValues: [],
		prefixedValues: [],
		outputIndexes: [],
		profileValue: undefined,
		unlockValue: undefined,
		hostCandidates: undefined,
	};

	let position = 0;
	while (position < cookieHeader.length) {
		const separator = cookieHeader.indexOf(";", position);
		const segmentEnd = separator === -1 ? cookieHeader.length : separator;
		const start = trimmedStart(cookieHeader, position, segmentEnd);
		const end = trimmedEnd(cookieHeader, start, segmentEnd);
		position = segmentEnd + 1;
		if (start >= end) continue;

		const equals = cookieHeader.indexOf("=", start);
		const hasEquals = equals !== -1 && equals < end;
		const nameEnd = hasEquals ? equals : end;
		const authStart = authBaseStart(cookieHeader, start, nameEnd);
		if (authStart === -1) {
			state.out.push(cookieHeader.slice(start, end));
			if (hasEquals) collectPassthroughPieces(state, cookieHeader, start, equals, end);
			continue;
		}

		const value = hasEquals ? cookieHeader.slice(equals + 1, end) : "";
		recordAuthCookie(state, cookieHeader.slice(authStart, nameEnd), authStart > start, value);
	}

	const { adapted, sessionCandidates } = finishAdaptedCookies(state, scheme);

	return { adapted, scanned: true, profileValue: state.profileValue, unlockValue: state.unlockValue, sessionCandidates };
}

/** Rewrites a request's `Cookie` header for the scheme; see {@link adaptRequestCookiesDetailed}. */
export function adaptRequestCookies(cookieHeader: string, scheme: CookieScheme): string {
	return adaptRequestCookiesDetailed(cookieHeader, scheme).adapted;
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
