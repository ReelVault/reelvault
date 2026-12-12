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

interface CookieSegment {
	start: number;
	end: number;
	eq: number;
	keyStart: number;
}

function readProfileCookie(state: AuthCookieScanState, cookieHeader: string, segment: CookieSegment): void {
	if (state.profileFound && state.unlockFound) return;

	const keyEnd = trimmedEnd(cookieHeader, segment.keyStart, segment.eq);
	const keyLength = keyEnd - segment.keyStart;
	if (
		!state.profileFound &&
		keyLength === CURRENT_PROFILE_ID_COOKIE.length &&
		cookieHeader.startsWith(CURRENT_PROFILE_ID_COOKIE, segment.keyStart)
	) {
		state.profileFound = true;
		state.cookies.currentProfileId = decodeCookieValue(sliceTrimmedValue(cookieHeader, segment.eq + 1, segment.end));
		return;
	}
	if (
		!state.unlockFound &&
		keyLength === PROFILE_UNLOCK_COOKIE.length &&
		cookieHeader.startsWith(PROFILE_UNLOCK_COOKIE, segment.keyStart)
	) {
		state.unlockFound = true;
		state.cookies.profileUnlock = decodeCookieValue(sliceTrimmedValue(cookieHeader, segment.eq + 1, segment.end));
	}
}

function readSessionCookie(state: AuthCookieScanState, cookieHeader: string, segment: CookieSegment): void {
	if (state.sessionDone) return;

	const sessionKeyStart = segment.start === 0 ? segment.start : segment.keyStart;
	if (!isSessionTokenKey(cookieHeader, sessionKeyStart, segment.eq)) return;

	const rawSessionToken = cookieHeader.slice(segment.eq + 1, segment.end);
	if (rawSessionToken === "") return;

	state.sessionDone = true;
	try {
		state.cookies.sessionToken = decodeURIComponent(rawSessionToken);
	} catch {
		state.cookies.sessionToken = undefined;
	}
}

/**
 * Extracts the cookies the auth derive needs in one scan of the `Cookie`
 * header, mirroring what Elysia's jar returned for `current_profile_id` and
 * `profile_unlock` (first occurrence wins, spaces/tabs around the name and
 * value trimmed, quotes kept) plus the session token the session resolver
 * used to regex out of the same header. Runs only on credentialed,
 * non-public requests, so public traffic never pays for it.
 */
export function extractAuthCookies(cookieHeader: string | null): AuthCookies {
	const state: AuthCookieScanState = {
		cookies: { currentProfileId: undefined, profileUnlock: undefined, sessionToken: undefined },
		profileFound: false,
		unlockFound: false,
		sessionDone: false,
	};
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

		const segment: CookieSegment = { start: segmentStart, end: segmentEnd, eq, keyStart: trimmedStart(cookieHeader, segmentStart, eq) };
		readProfileCookie(state, cookieHeader, segment);
		readSessionCookie(state, cookieHeader, segment);
		if (state.profileFound && state.unlockFound && state.sessionDone) break;
		segmentStart = segmentEnd + 1;
	}

	return state.cookies;
}
