import { createHmac, hkdfSync } from "node:crypto";

import { MemoryCache } from "@/utils/cache/memory.cache";
import { constantTimeEquals, createHash } from "@/utils/crypto/crypto.utils";

/**
 * Stateless proof that a PIN-protected profile was unlocked by this client.
 *
 * The account session alone must not grant access to a PIN-protected profile —
 * the profile PIN is a lock *within* the account. A signed cookie (HMAC over
 * `profileId.expiry.pinFingerprint`) is set on a successful switch/quick-connect
 * and verified by the auth middleware, so `x-profile-id`/`current_profile_id`
 * cannot bypass the PIN without the token.
 *
 * Binding the fingerprint of the stored PIN hash means changing (or adding) a PIN
 * invalidates every previously issued unlock token.
 */
export const PROFILE_UNLOCK_COOKIE = "profile_unlock";

const TOKEN_SEPARATOR = ".";
/** Domain-separated signing key: the master secret also signs Better Auth state, so this token must not share the raw key. */
const HKDF_SALT = "reelvault:profile-unlock:v1";
const HKDF_INFO = "reelvault:profile-unlock-signing-key";
const SIGNING_KEY_BYTES = 32;
/** Lifetime of a profile-unlock token. The cookie that carries it must use the
 * same value, so both the signer and the cookie writer read this constant. */
export const PROFILE_UNLOCK_TTL_SECONDS = 60 * 60;

/**
 * Fingerprints of stored PIN hashes. The hash only changes when the PIN does,
 * so the digest is memoised (bounded); a changed PIN is a different cache key.
 */
const pinFingerprints = new MemoryCache<string>({ ttlMs: -1, maxSize: 64, name: "profile-pin-fingerprint" });

/** Stable, non-reversible marker for a stored PIN hash. Empty when there is no PIN. */
export function profilePinFingerprint(pin: string | null | undefined): string {
	if (!pin) return "";

	const cached = pinFingerprints.get(pin);
	if (cached !== null) return cached;

	const fingerprint = createHash("sha256").update(pin).digest("base64url").slice(0, 16);
	pinFingerprints.set(pin, fingerprint);

	return fingerprint;
}

let cachedSigningSecret: string | undefined;
let cachedSigningKey: Buffer | undefined;

/** HKDF is a pure function of the secret - memoise the derived key, recomputing when the secret changes. */
function signingKey(secret: string): Buffer {
	if (cachedSigningSecret === secret && cachedSigningKey) return cachedSigningKey;

	cachedSigningSecret = secret;
	cachedSigningKey = Buffer.from(hkdfSync("sha256", secret, HKDF_SALT, HKDF_INFO, SIGNING_KEY_BYTES));

	return cachedSigningKey;
}

function signatureFor(payload: string, secret: string): string {
	return createHmac("sha256", signingKey(secret)).update(payload).digest("base64url");
}

/**
 * Whether a profile may be selected with the given signed unlock token.
 * Profiles without a PIN are always unlocked; a PIN-protected one requires a
 * valid token bound to the current PIN fingerprint.
 */
export function isProfileUnlocked(
	profile: { id: string; pin: string | null | undefined },
	unlockToken: string | undefined,
	secret: string,
	sessionId: string | undefined,
): boolean {
	if (!profile.pin) return true;

	const unlock = verifyProfileUnlock(unlockToken, secret);

	return (
		Boolean(sessionId) &&
		unlock?.profileId === profile.id &&
		unlock.sessionId === sessionId &&
		unlock.pinFingerprint === profilePinFingerprint(profile.pin)
	);
}

/**
 * True when a PIN-protected profile still needs its PIN: no stored PIN means
 * unlocked, and a valid token bound to the current PIN unlocks it.
 */
export function isProfileLocked(
	profile: { id: string; pin: string | null | undefined } | null | undefined,
	unlockToken: string | undefined,
	secret: string,
	sessionId: string | undefined,
): boolean {
	if (!profile?.pin) return false;

	return !isProfileUnlocked(profile, unlockToken, secret, sessionId);
}

export function signProfileUnlock(
	profileId: string,
	sessionId: string,
	secret: string,
	pinFingerprint = "",
	ttlSeconds = PROFILE_UNLOCK_TTL_SECONDS,
): string {
	const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
	const payload = `${profileId}${TOKEN_SEPARATOR}${expiresAt}${TOKEN_SEPARATOR}${pinFingerprint}${TOKEN_SEPARATOR}${sessionId}`;

	return `${payload}${TOKEN_SEPARATOR}${signatureFor(payload, secret)}`;
}

interface VerifiedProfileUnlock {
	profileId: string;
	expiresAt: number;
	pinFingerprint: string;
	sessionId: string;
}

const MAX_VERIFIED_UNLOCK_ENTRIES = 200;

/**
 * Memo of HMAC-verified unlock payloads, keyed by token plus a tag of the
 * signing secret and expiring with the token itself. Only a payload that
 * passed the signature check is stored, so a rotated secret misses (its tag
 * differs) and re-verifies. The profile-id/PIN-fingerprint comparisons stay
 * per call in `isProfileUnlocked`, so a changed PIN still locks the profile
 * even on a cache hit.
 */
const verifiedUnlocks = new MemoryCache<VerifiedProfileUnlock>({
	ttlMs: -1,
	maxSize: MAX_VERIFIED_UNLOCK_ENTRIES,
	expiresAt: (verified) => verified.expiresAt * 1000 - 1,
	name: "profile-unlock-verified",
});

let cachedSecret: string | undefined;
let cachedSecretTag = "";

/** Full sha256 of the secret, memoised for the last secret seen (cast-token precedent). */
function secretTag(secret: string): string {
	if (cachedSecret === secret) return cachedSecretTag;

	cachedSecret = secret;
	cachedSecretTag = createHash("sha256").update(secret).digest("base64url");

	return cachedSecretTag;
}

export function verifyProfileUnlock(
	token: string | undefined,
	secret: string,
): { profileId: string; expiresAt: number; pinFingerprint: string; sessionId: string } | null {
	if (!token) return null;

	const cacheKey = `${secretTag(secret)}:${token}`;
	const cached = verifiedUnlocks.get(cacheKey);
	if (cached !== null) return { ...cached };

	const parts = token.split(TOKEN_SEPARATOR);
	if (parts.length !== 5) return null;

	const [profileId, expiresText, pinFingerprint, sessionId, signature] = parts;
	if (!(profileId && expiresText && signature && sessionId)) return null;

	const expiresAt = Number.parseInt(expiresText, 10);
	if (!Number.isFinite(expiresAt) || expiresAt <= Math.floor(Date.now() / 1000)) return null;

	const fingerprint = pinFingerprint ?? "";
	const expected = signatureFor(
		`${profileId}${TOKEN_SEPARATOR}${expiresText}${TOKEN_SEPARATOR}${fingerprint}${TOKEN_SEPARATOR}${sessionId}`,
		secret,
	);
	if (!constantTimeEquals(signature, expected)) return null;

	const verified: VerifiedProfileUnlock = { profileId, expiresAt, pinFingerprint: fingerprint, sessionId };
	verifiedUnlocks.set(cacheKey, { ...verified });

	return verified;
}
