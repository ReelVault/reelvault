import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { isProfileLocked, isProfileUnlocked, profilePinFingerprint, signProfileUnlock, verifyProfileUnlock } from "./profile-unlock.utils";

const SECRET = "test-secret-key";

describe("profile unlock token", () => {
	test("round-trips a valid token including its PIN fingerprint", () => {
		const token = signProfileUnlock("profile-1", SECRET, profilePinFingerprint("$argon2id$stored-hash"), 60);
		const verified = verifyProfileUnlock(token, SECRET);

		expect(verified?.profileId).toBe("profile-1");
		// sha256("$argon2id$stored-hash") in base64url, truncated to 16 characters.
		expect(verified?.pinFingerprint).toBe("FTCpVyNENg3xN0Gm");
	});

	test("rejects a tampered token or wrong secret", () => {
		const token = signProfileUnlock("profile-1", SECRET, "", 60);
		expect(verifyProfileUnlock(`${token}x`, SECRET)).toBeNull();
		expect(verifyProfileUnlock(token, "other-secret")).toBeNull();
	});

	test("signs with a key derived from the server secret, so a token forged with the raw secret is refused", () => {
		const token = signProfileUnlock("profile-1", SECRET, "", 60);
		const payload = token.split(".").slice(0, 3).join(".");
		const forged = `${payload}.${createHmac("sha256", SECRET).update(payload).digest("base64url")}`;

		expect(verifyProfileUnlock(token, SECRET)?.profileId).toBe("profile-1");
		expect(verifyProfileUnlock(forged, SECRET)).toBeNull();
	});

	test("rejects a token under a rotated secret after it verified under the original secret", () => {
		const token = signProfileUnlock("profile-1", SECRET, profilePinFingerprint("$argon2id$stored-hash"), 60);

		expect(verifyProfileUnlock(token, SECRET)?.profileId).toBe("profile-1");
		expect(verifyProfileUnlock(token, "rotated-secret")).toBeNull();
		expect(verifyProfileUnlock(token, SECRET)?.pinFingerprint).toBe("FTCpVyNENg3xN0Gm");
		expect(verifyProfileUnlock(token, "rotated-secret")).toBeNull();
	});

	test("still verifies the original token after a tampered copy of it was rejected", () => {
		const token = signProfileUnlock("profile-1", SECRET, profilePinFingerprint("$argon2id$stored-hash"), 60);

		expect(verifyProfileUnlock(token, SECRET)?.profileId).toBe("profile-1");
		expect(verifyProfileUnlock(`${token}x`, SECRET)).toBeNull();
		expect(verifyProfileUnlock(token, SECRET)?.profileId).toBe("profile-1");
	});

	test("rejects a token whose profile id was changed after signing", () => {
		const token = signProfileUnlock("profile-1", SECRET, "", 60);

		expect(verifyProfileUnlock(token.replace("profile-1", "profile-2"), SECRET)).toBeNull();
	});

	test("rejects an expired token", () => {
		const token = signProfileUnlock("profile-1", SECRET, "", -1);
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
		expect(isProfileUnlocked({ id: "profile-1", pin: null }, undefined, SECRET)).toBeTrue();
	});

	test("opens a PIN-protected profile with a token for that profile and its current PIN", () => {
		const token = signProfileUnlock("profile-1", SECRET, profilePinFingerprint(pin), 60);

		expect(isProfileUnlocked({ id: "profile-1", pin }, token, SECRET)).toBeTrue();
	});

	test("refuses a PIN-protected profile for a token of another profile, a changed PIN or no token", () => {
		const token = signProfileUnlock("profile-1", SECRET, profilePinFingerprint(pin), 60);

		expect(isProfileUnlocked({ id: "profile-2", pin }, token, SECRET)).toBeFalse();
		expect(isProfileUnlocked({ id: "profile-1", pin: "$argon2id$new-hash" }, token, SECRET)).toBeFalse();
		expect(isProfileUnlocked({ id: "profile-1", pin }, undefined, SECRET)).toBeFalse();
	});
});

describe("isProfileLocked", () => {
	const pin = "$argon2id$stored-hash";

	test("is false without a profile or without a stored PIN", () => {
		expect(isProfileLocked(null, undefined, SECRET)).toBeFalse();
		expect(isProfileLocked({ id: "profile-1", pin: null }, undefined, SECRET)).toBeFalse();
	});

	test("is true for a PIN-protected profile without its token", () => {
		expect(isProfileLocked({ id: "profile-1", pin }, undefined, SECRET)).toBeTrue();
	});

	test("is false for a valid token bound to the current PIN", () => {
		const token = signProfileUnlock("profile-1", SECRET, profilePinFingerprint(pin), 60);

		expect(isProfileLocked({ id: "profile-1", pin }, token, SECRET)).toBeFalse();
	});

	test("relocks when the PIN changes after the token verified for the old PIN", () => {
		const token = signProfileUnlock("profile-1", SECRET, profilePinFingerprint(pin), 60);

		expect(isProfileLocked({ id: "profile-1", pin }, token, SECRET)).toBeFalse();
		expect(isProfileLocked({ id: "profile-1", pin }, token, SECRET)).toBeFalse();
		expect(isProfileLocked({ id: "profile-1", pin: "$argon2id$new-hash" }, token, SECRET)).toBeTrue();
		expect(isProfileLocked({ id: "profile-1", pin }, token, SECRET)).toBeFalse();
	});

	test("stays locked for an expired or empty token", () => {
		const expired = signProfileUnlock("profile-1", SECRET, profilePinFingerprint(pin), -1);

		expect(isProfileLocked({ id: "profile-1", pin }, expired, SECRET)).toBeTrue();
		expect(isProfileLocked({ id: "profile-1", pin }, "", SECRET)).toBeTrue();
	});

	test("stays true for a token of another profile or a changed PIN", () => {
		const other = signProfileUnlock("profile-2", SECRET, profilePinFingerprint(pin), 60);
		const stale = signProfileUnlock("profile-1", SECRET, profilePinFingerprint("old-hash"), 60);

		expect(isProfileLocked({ id: "profile-1", pin }, other, SECRET)).toBeTrue();
		expect(isProfileLocked({ id: "profile-1", pin }, stale, SECRET)).toBeTrue();
	});
});
