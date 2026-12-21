import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";

import {
	isProfileLocked,
	isProfileUnlocked,
	PROFILE_UNLOCK_TTL_SECONDS,
	profilePinFingerprint,
	signProfileUnlock,
	verifyProfileUnlock,
} from "./profile-unlock.utils";

const SECRET = "test-secret-key";
const SESSION = "session-1";

describe("profile unlock token", () => {
	test("round-trips a valid token including its PIN fingerprint and session binding", () => {
		const token = signProfileUnlock("profile-1", SESSION, SECRET, profilePinFingerprint("$argon2id$stored-hash"), 60);
		const verified = verifyProfileUnlock(token, SECRET);

		expect(verified?.profileId).toBe("profile-1");
		expect(verified?.sessionId).toBe(SESSION);
		// sha256("$argon2id$stored-hash") in base64url, truncated to 16 characters.
		expect(verified?.pinFingerprint).toBe("FTCpVyNENg3xN0Gm");
	});

	test("defaults to a one-hour lifetime", () => {
		const nowSeconds = Math.floor(Date.now() / 1000);
		const token = signProfileUnlock("profile-1", SESSION, SECRET, "");
		const verified = verifyProfileUnlock(token, SECRET);

		expect(PROFILE_UNLOCK_TTL_SECONDS).toBe(3600);
		expect(verified?.expiresAt).toBeGreaterThanOrEqual(nowSeconds + 3595);
		expect(verified?.expiresAt).toBeLessThanOrEqual(nowSeconds + 3605);
	});

	test("rejects a tampered token or wrong secret", () => {
		const token = signProfileUnlock("profile-1", SESSION, SECRET, "", 60);
		expect(verifyProfileUnlock(`${token}x`, SECRET)).toBeNull();
		expect(verifyProfileUnlock(token, "other-secret")).toBeNull();
	});

	test("signs with a key derived from the server secret, so a token forged with the raw secret is refused", () => {
		const token = signProfileUnlock("profile-1", SESSION, SECRET, "", 60);
		const payload = token.split(".").slice(0, 4).join(".");
		const forged = `${payload}.${createHmac("sha256", SECRET).update(payload).digest("base64url")}`;

		expect(verifyProfileUnlock(token, SECRET)?.profileId).toBe("profile-1");
		expect(verifyProfileUnlock(forged, SECRET)).toBeNull();
	});

	test("rejects a token under a rotated secret after it verified under the original secret", () => {
		const token = signProfileUnlock("profile-1", SESSION, SECRET, profilePinFingerprint("$argon2id$stored-hash"), 60);

		expect(verifyProfileUnlock(token, SECRET)?.profileId).toBe("profile-1");
		expect(verifyProfileUnlock(token, "rotated-secret")).toBeNull();
		expect(verifyProfileUnlock(token, SECRET)?.pinFingerprint).toBe("FTCpVyNENg3xN0Gm");
		expect(verifyProfileUnlock(token, "rotated-secret")).toBeNull();
	});

	test("still verifies the original token after a tampered copy of it was rejected", () => {
		const token = signProfileUnlock("profile-1", SESSION, SECRET, profilePinFingerprint("$argon2id$stored-hash"), 60);

		expect(verifyProfileUnlock(token, SECRET)?.profileId).toBe("profile-1");
		expect(verifyProfileUnlock(`${token}x`, SECRET)).toBeNull();
		expect(verifyProfileUnlock(token, SECRET)?.profileId).toBe("profile-1");
	});

	test("rejects a token whose profile id was changed after signing", () => {
		const token = signProfileUnlock("profile-1", SESSION, SECRET, "", 60);

		expect(verifyProfileUnlock(token.replace("profile-1", "profile-2"), SECRET)).toBeNull();
	});

	test("rejects a token whose session id was changed after signing", () => {
		const token = signProfileUnlock("profile-1", SESSION, SECRET, "", 60);

		expect(verifyProfileUnlock(token.replace(`.${SESSION}.`, ".session-2."), SECRET)).toBeNull();
	});

	test("rejects an expired token", () => {
		const token = signProfileUnlock("profile-1", SESSION, SECRET, "", -1);
		expect(verifyProfileUnlock(token, SECRET)).toBeNull();
	});

	test("rejects malformed input", () => {
		expect(verifyProfileUnlock(undefined, SECRET)).toBeNull();
		expect(verifyProfileUnlock("", SECRET)).toBeNull();
		expect(verifyProfileUnlock("not-a-token", SECRET)).toBeNull();
	});

	test("fingerprints the stored PIN hash and is empty without a PIN", () => {
		// The fingerprint is the base64url sha256 of the stored PIN hash, cut to 16 characters.
		expect(profilePinFingerprint("$argon2id$stored-hash")).toBe("FTCpVyNENg3xN0Gm");
		expect(profilePinFingerprint("hash-a")).toBe("QAB1BpwZe7ywEUxm");
		expect(profilePinFingerprint("hash-b")).toBe("WA423ob-X94kwNZ9");
		expect(profilePinFingerprint(null)).toBe("");
	});
});

describe("isProfileUnlocked", () => {
	const pin = "$argon2id$stored-hash";

	test("lets a profile without a PIN open with no token", () => {
		expect(isProfileUnlocked({ id: "profile-1", pin: null }, undefined, SECRET, SESSION)).toBeTrue();
	});

	test("opens a PIN-protected profile with a token for that profile, its current PIN and this session", () => {
		const token = signProfileUnlock("profile-1", SESSION, SECRET, profilePinFingerprint(pin), 60);

		expect(isProfileUnlocked({ id: "profile-1", pin }, token, SECRET, SESSION)).toBeTrue();
	});

	test("refuses a token from another session, another profile, a changed PIN or no token", () => {
		const token = signProfileUnlock("profile-1", SESSION, SECRET, profilePinFingerprint(pin), 60);

		expect(isProfileUnlocked({ id: "profile-1", pin }, token, SECRET, "session-2")).toBeFalse();
		expect(isProfileUnlocked({ id: "profile-1", pin }, token, SECRET, undefined)).toBeFalse();
		expect(isProfileUnlocked({ id: "profile-2", pin }, token, SECRET, SESSION)).toBeFalse();
		expect(isProfileUnlocked({ id: "profile-1", pin: "$argon2id$new-hash" }, token, SECRET, SESSION)).toBeFalse();
		expect(isProfileUnlocked({ id: "profile-1", pin }, undefined, SECRET, SESSION)).toBeFalse();
	});
});

describe("isProfileLocked", () => {
	const pin = "$argon2id$stored-hash";

	test("is false without a profile or without a stored PIN", () => {
		expect(isProfileLocked(null, undefined, SECRET, SESSION)).toBeFalse();
		expect(isProfileLocked({ id: "profile-1", pin: null }, undefined, SECRET, SESSION)).toBeFalse();
	});

	test("is true for a PIN-protected profile without its token", () => {
		expect(isProfileLocked({ id: "profile-1", pin }, undefined, SECRET, SESSION)).toBeTrue();
	});

	test("is false for a valid token bound to the current PIN and session", () => {
		const token = signProfileUnlock("profile-1", SESSION, SECRET, profilePinFingerprint(pin), 60);

		expect(isProfileLocked({ id: "profile-1", pin }, token, SECRET, SESSION)).toBeFalse();
	});

	test("stays locked when replayed from another session", () => {
		const token = signProfileUnlock("profile-1", SESSION, SECRET, profilePinFingerprint(pin), 60);

		expect(isProfileLocked({ id: "profile-1", pin }, token, SECRET, "session-2")).toBeTrue();
	});

	test("relocks when the PIN changes after the token verified for the old PIN", () => {
		const token = signProfileUnlock("profile-1", SESSION, SECRET, profilePinFingerprint(pin), 60);

		expect(isProfileLocked({ id: "profile-1", pin }, token, SECRET, SESSION)).toBeFalse();
		expect(isProfileLocked({ id: "profile-1", pin }, token, SECRET, SESSION)).toBeFalse();
		expect(isProfileLocked({ id: "profile-1", pin: "$argon2id$new-hash" }, token, SECRET, SESSION)).toBeTrue();
		expect(isProfileLocked({ id: "profile-1", pin }, token, SECRET, SESSION)).toBeFalse();
	});

	test("stays locked for an expired or empty token", () => {
		const expired = signProfileUnlock("profile-1", SESSION, SECRET, profilePinFingerprint(pin), -1);

		expect(isProfileLocked({ id: "profile-1", pin }, expired, SECRET, SESSION)).toBeTrue();
		expect(isProfileLocked({ id: "profile-1", pin }, "", SECRET, SESSION)).toBeTrue();
	});

	test("stays true for a token of another profile or a changed PIN", () => {
		const other = signProfileUnlock("profile-2", SESSION, SECRET, profilePinFingerprint(pin), 60);
		const stale = signProfileUnlock("profile-1", SESSION, SECRET, profilePinFingerprint("old-hash"), 60);

		expect(isProfileLocked({ id: "profile-1", pin }, other, SECRET, SESSION)).toBeTrue();
		expect(isProfileLocked({ id: "profile-1", pin }, stale, SECRET, SESSION)).toBeTrue();
	});
});
