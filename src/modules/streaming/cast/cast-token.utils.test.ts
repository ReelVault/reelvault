import { expect, test } from "bun:test";
import { mintCastLink, redactCastLinkPath, verifyCastLink } from "./cast-token.utils";

const NOW = 1_000_000;
const CLAIMS = { sessionId: "session-1", mediaFileId: "file-1", userId: "user-1", expiresAt: NOW + 60_000 };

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
