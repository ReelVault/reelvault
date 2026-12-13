import type { AdaptedRequestCookies } from "@/utils/http/cookie-scheme.utils";

const CURRENT_PROFILE_ID_COOKIE = "current_profile_id";
const PROFILE_UNLOCK_COOKIE = "profile_unlock";
const SESSION_TOKEN_COOKIE = "better-auth.session_token";
const SECURE_SESSION_TOKEN_COOKIE = "__Secure-better-auth.session_token";
const HOST_SESSION_TOKEN_COOKIE = "__Host-better-auth.session_token";

/** The cookie values the auth derive acts on, extracted from one header pass. */
export interface AuthCookies {
	/** `current_profile_id` exactly as Elysia's cookie jar exposed it: a string, a parsed JSON value, `null` for a malformed percent escape, or `undefined` when absent. */
	currentProfileId: unknown;
	/** `profile_unlock` under the same rules as `currentProfileId`. */
	profileUnlock: unknown;
	/** The decoded better-auth session token, or `undefined` when the header carries none the old resolver regex would have matched. */
	sessionToken: string | undefined;
}

function isCookieSpace(code: number): boolean {
	return code === 0x20 || code === 0x09;
}

function trimmedStart(value: string, start: number, end: number): number {
	let index = start;
	while (index < end && isCookieSpace(value.charCodeAt(index))) index++;
	return index;
}

function trimmedEnd(value: string, start: number, end: number): number {
	let index = end;
	while (index > start && isCookieSpace(value.charCodeAt(index - 1))) index--;
	return index;
}

function sliceTrimmedValue(value: string, start: number, end: number): string {
	return value.slice(trimmedStart(value, start, end), trimmedEnd(value, start, end));
}

/**
 * Replicates Elysia's cookie value pipeline for one raw value: the `cookie`
 * package's decode (a malformed escape keeps the raw value), then
 * fast-decode (a malformed escape yields `null`), then the `{...}`/`[...]`
 * JSON probe. Native `decodeURIComponent` rejects the same escapes
 * fast-decode rejects, so the second pass maps a throw to `null`.
 */
function decodeCookieValue(raw: string): unknown {
	let value = raw;
	if (value.includes("%")) {
		try {
			value = decodeURIComponent(value);
		} catch {
			value = raw;
		}
	}

	let decoded: string | null = value;
	if (decoded.includes("%")) {
		try {
			decoded = decodeURIComponent(decoded);
		} catch {
			decoded = null;
		}
	}
	if (!decoded) return decoded;

	const starts = decoded.charCodeAt(0);
	const ends = decoded.charCodeAt(decoded.length - 1);
	if ((starts === 123 && ends === 125) || (starts === 91 && ends === 93)) {
		try {
			return JSON.parse(decoded);
		} catch {
			return decoded;
		}
	}

	return decoded;
}

/**
 * Whether the segment key between `keyStart` and `eq` is a session-token
 * name. Unlike the profile cookies the old resolver regex required the name
 * to end exactly at `=` and read the value with no trimming, so this keeps
 * that shape; the caller passes the untrimmed start for the first segment
 * (the regex `^` anchor) and the trimmed start after a `;`.
 */
function isSessionTokenKey(value: string, keyStart: number, eq: number): boolean {
	const keyLength = eq - keyStart;
	if (keyLength === SESSION_TOKEN_COOKIE.length) return value.startsWith(SESSION_TOKEN_COOKIE, keyStart);
	if (keyLength === SECURE_SESSION_TOKEN_COOKIE.length) return value.startsWith(SECURE_SESSION_TOKEN_COOKIE, keyStart);
	if (keyLength === HOST_SESSION_TOKEN_COOKIE.length) return value.startsWith(HOST_SESSION_TOKEN_COOKIE, keyStart);
	return false;
}

interface AuthCookieScanState {
	cookies: AuthCookies;
	profileFound: boolean;
	unlockFound: boolean;
	sessionDone: boolean;
}

function readProfileCookie(state: AuthCookieScanState, cookieHeader: string, keyStart: number, eq: number, end: number): void {
	if (state.profileFound && state.unlockFound) return;

	const keyEnd = trimmedEnd(cookieHeader, keyStart, eq);
	const keyLength = keyEnd - keyStart;
	if (
		!state.profileFound &&
		keyLength === CURRENT_PROFILE_ID_COOKIE.length &&
		cookieHeader.startsWith(CURRENT_PROFILE_ID_COOKIE, keyStart)
	) {
		state.profileFound = true;
		state.cookies.currentProfileId = decodeCookieValue(sliceTrimmedValue(cookieHeader, eq + 1, end));
		return;
	}
	if (!state.unlockFound && keyLength === PROFILE_UNLOCK_COOKIE.length && cookieHeader.startsWith(PROFILE_UNLOCK_COOKIE, keyStart)) {
		state.unlockFound = true;
		state.cookies.profileUnlock = decodeCookieValue(sliceTrimmedValue(cookieHeader, eq + 1, end));
	}
}

/** Decodes one raw session token once; a malformed escape reads as no token. A token without `%` decodes to itself. */
function decodeSessionToken(raw: string): string | undefined {
	try {
		return raw.includes("%") ? decodeURIComponent(raw) : raw;
	} catch {
		return undefined;
	}
}

function readSessionCookie(state: AuthCookieScanState, cookieHeader: string, sessionKeyStart: number, eq: number, end: number): void {
	if (state.sessionDone) return;

	if (!isSessionTokenKey(cookieHeader, sessionKeyStart, eq)) return;

	const rawSessionToken = cookieHeader.slice(eq + 1, end);
	if (rawSessionToken === "") return;

	state.sessionDone = true;
	state.cookies.sessionToken = decodeSessionToken(rawSessionToken);
}

/**
 * Extracts the cookies the auth derive needs in one scan of the `Cookie`
 * header, mirroring what Elysia's jar returned for `current_profile_id` and
 * `profile_unlock` (first occurrence wins, spaces/tabs around the name and
 * value trimmed, quotes kept) plus the session token the session resolver
 * used to regex out of the same header. Runs only on credentialed,
 * non-public requests, so public traffic never pays for it.
 */
function createScanState(): AuthCookieScanState {
	return {
		cookies: { currentProfileId: undefined, profileUnlock: undefined, sessionToken: undefined },
		profileFound: false,
		unlockFound: false,
		sessionDone: false,
	};
}

export function extractAuthCookies(cookieHeader: string | null): AuthCookies {
	const state = createScanState();
	if (!cookieHeader) return state.cookies;

	let segmentStart = 0;
	while (segmentStart < cookieHeader.length) {
		let segmentEnd = cookieHeader.indexOf(";", segmentStart);
		if (segmentEnd === -1) segmentEnd = cookieHeader.length;

		const eq = cookieHeader.indexOf("=", segmentStart);
		if (eq === -1 || eq >= segmentEnd) {
			segmentStart = segmentEnd + 1;
			continue;
		}

		const keyStart = trimmedStart(cookieHeader, segmentStart, eq);
		readProfileCookie(state, cookieHeader, keyStart, eq, segmentEnd);
		readSessionCookie(state, cookieHeader, segmentStart === 0 ? segmentStart : keyStart, eq, segmentEnd);
		if (state.profileFound && state.unlockFound && state.sessionDone) break;
		segmentStart = segmentEnd + 1;
	}

	return state.cookies;
}

/**
 * The auth cookies from pieces the adaptation scan collected off the adapted segments: the raw
 * profile values are trimmed and decoded exactly as `extractAuthCookies` decodes the adapted
 * header's, and the session token is the first non-empty candidate in adapted order, decoded
 * once — a malformed escape reads as no token, as the header scan does.
 */
/**
 * One raw profile piece, trimmed and decoded as the header scan decodes it. A piece needing no
 * trim, carrying no `%` and not opening a JSON value decodes to itself, so it skips the slice.
 */
function decodeProfilePiece(raw: string | undefined): unknown {
	if (raw === undefined) return undefined;

	const first = raw.charCodeAt(0);
	const last = raw.charCodeAt(raw.length - 1);
	if (first !== 32 && first !== 9 && last !== 32 && last !== 9 && first !== 123 && first !== 91 && !raw.includes("%")) return raw;

	return decodeCookieValue(sliceTrimmedValue(raw, 0, raw.length));
}

export function extractAuthCookiesFromPieces(pieces: AdaptedRequestCookies): AuthCookies {
	let sessionToken: string | undefined;
	for (const candidate of pieces.sessionCandidates) {
		if (candidate.rawValue === "") continue;
		sessionToken = decodeSessionToken(candidate.rawValue);
		break;
	}

	return {
		currentProfileId: decodeProfilePiece(pieces.profileValue),
		profileUnlock: decodeProfilePiece(pieces.unlockValue),
		sessionToken,
	};
}

/**
 * Auth pieces stashed by the cookie-scheme middleware, which runs first and rewrites the
 * request's header from the same scan that collected them. Keyed by the Request object, so an
 * entry dies with the request and can never be read by another request.
 */
const authPiecesByRequest = new WeakMap<Request, AdaptedRequestCookies>();

/** Stashes one request's adapted auth pieces for `extractAuthCookiesForRequest`. */
export function stashAdaptedAuthPieces(request: Request, pieces: AdaptedRequestCookies): void {
	authPiecesByRequest.set(request, pieces);
}

/**
 * The auth cookies of one request: from the pieces the cookie-scheme middleware stashed when
 * adaptation scanned the header, or — on a scheme match, or when that middleware is not in the
 * stack — by extracting from the request's (unchanged) header, as before.
 */
export function extractAuthCookiesForRequest(request: Request): AuthCookies {
	const pieces = authPiecesByRequest.get(request);
	if (pieces) return extractAuthCookiesFromPieces(pieces);

	return extractAuthCookies(request.headers.get("cookie"));
}
