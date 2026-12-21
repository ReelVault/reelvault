import { afterEach, expect, test } from "bun:test";

import { env } from "@/config/env.config";

import { mintCastLink, redactCastLinkPath, verifyCastLink } from "./cast-token.utils";

const NOW = 1_000_000;
const CLAIMS = { sessionId: "session-1", mediaFileId: "file-1", userId: "user-1", expiresAt: NOW + 60_000 };
const ORIGINAL_SECRET = env.BETTER_AUTH_SECRET;
const FIRST_SECRET = "test-secret-with-at-least-32-characters";
const SECOND_SECRET = "second-secret-also-at-least-32-chars";
const UNICODE_SECRET = "ünïcödé-🔑-sëcrët-wïth-üñïcode";

afterEach(() => {
	env.BETTER_AUTH_SECRET = ORIGINAL_SECRET;
});

function mintWithSecret(secret: string): string {
	env.BETTER_AUTH_SECRET = secret;

	return mintCastLink(CLAIMS);
}

test("a minted link verifies to the claims it was minted with", () => {
	expect(verifyCastLink(mintCastLink(CLAIMS), NOW)).toEqual({ status: "valid", claims: CLAIMS });
});

test("a link is refused as expired from the moment its expiry passes", () => {
	const link = mintCastLink(CLAIMS);

	expect(verifyCastLink(link, CLAIMS.expiresAt - 1)).toEqual({ status: "valid", claims: CLAIMS });
	expect(verifyCastLink(link, CLAIMS.expiresAt)).toEqual({ status: "expired" });
});

test("a link whose payload was edited is refused as invalid, even though its expiry is still ahead", () => {
	const [, signature] = mintCastLink(CLAIMS).split(".");
	const forged = Buffer.from(JSON.stringify({ ...CLAIMS, mediaFileId: "file-2" })).toString("base64url");

	expect(verifyCastLink(`${forged}.${signature}`, NOW)).toEqual({ status: "invalid" });
});

test.each([
	["without a signature", "payload-only"],
	["with an empty signature", "payload."],
	["with extra segments", "a.b.c"],
])("a link %s is refused as invalid", (_shape, link) => {
	expect(verifyCastLink(link, NOW)).toEqual({ status: "invalid" });
});

test("an oversized link is refused as invalid before it is decoded", () => {
	expect(verifyCastLink("x".repeat(2_000), NOW)).toEqual({ status: "invalid" });
});

test("the link segment of a cast path is replaced by a placeholder", () => {
	expect(redactCastLinkPath("/v1/playback-sessions/session-1/cast/abc.def/playlist")).toBe(
		"/v1/playback-sessions/session-1/cast/:link/playlist",
	);
});

test("a path without a cast link is returned unchanged", () => {
	expect(redactCastLinkPath("/v1/playback-sessions/session-1/playlist")).toBe("/v1/playback-sessions/session-1/playlist");
});

test("a cast link is redacted on a path that does not start with the versioned prefix", () => {
	expect(redactCastLinkPath("/playback-sessions/session-1/cast/abc.def")).toBe("/playback-sessions/session-1/cast/:link");
});

test("a cast-shaped path with no link segment is returned unchanged", () => {
	expect(redactCastLinkPath("/v1/playback-sessions/session-1/cast/")).toBe("/v1/playback-sessions/session-1/cast/");
	expect(redactCastLinkPath("/v1/cast-list/item")).toBe("/v1/cast-list/item");
});

// The expected links are the tokens signed for these secrets before the derived key was memoised:
// a secret change must recompute the key, so the token after the change matches a fresh process.
test("a secret change between mints signs with the new secret instead of the previous key", () => {
	expect(mintWithSecret(FIRST_SECRET)).toBe(
		"eyJzZXNzaW9uSWQiOiJzZXNzaW9uLTEiLCJtZWRpYUZpbGVJZCI6ImZpbGUtMSIsInVzZXJJZCI6InVzZXItMSIsImV4cGlyZXNBdCI6MTA2MDAwMH0.loCfBPJQCJd7_Ur7PNkGXsjWH0mBCR7b0rNrvi2FGpc",
	);

	const link = mintWithSecret(SECOND_SECRET);

	expect(link).toBe(
		"eyJzZXNzaW9uSWQiOiJzZXNzaW9uLTEiLCJtZWRpYUZpbGVJZCI6ImZpbGUtMSIsInVzZXJJZCI6InVzZXItMSIsImV4cGlyZXNBdCI6MTA2MDAwMH0.Ogoyk3Qn-Gh-zgUOAGAoRxISzgTj8EGFptwwRCAYsww",
	);
	expect(verifyCastLink(link, NOW)).toEqual({ status: "valid", claims: CLAIMS });
});

test.each([
	[
		"a unicode secret",
		UNICODE_SECRET,
		"eyJzZXNzaW9uSWQiOiJzZXNzaW9uLTEiLCJtZWRpYUZpbGVJZCI6ImZpbGUtMSIsInVzZXJJZCI6InVzZXItMSIsImV4cGlyZXNBdCI6MTA2MDAwMH0.pDRhtCwhrHAZJftVyZaoPFjF0Or4gFKol12wGcAVYpo",
	],
	[
		"an empty secret",
		"",
		"eyJzZXNzaW9uSWQiOiJzZXNzaW9uLTEiLCJtZWRpYUZpbGVJZCI6ImZpbGUtMSIsInVzZXJJZCI6InVzZXItMSIsImV4cGlyZXNBdCI6MTA2MDAwMH0.CNcoiaqXruW6gyS0_42rwLxCEphjoo3zVRAh92LUJ00",
	],
])("a link minted with %s matches the token the uncached derivation signed for that secret", (_shape, secret, expectedLink) => {
	mintWithSecret(FIRST_SECRET);

	expect(mintWithSecret(secret)).toBe(expectedLink);
	expect(verifyCastLink(expectedLink, NOW)).toEqual({ status: "valid", claims: CLAIMS });
});

test("a removed secret refuses to sign instead of reusing the previously derived key", () => {
	const link = mintWithSecret(FIRST_SECRET);

	Object.assign(env, { BETTER_AUTH_SECRET: undefined });

	expect(() => mintCastLink(CLAIMS)).toThrow(TypeError);
	expect(() => verifyCastLink(link, NOW)).toThrow(TypeError);
});
