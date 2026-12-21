import { afterEach, expect, test } from "bun:test";

import { insertSessions, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { createMockPlaybackDecision } from "../../../../tests/helpers/streaming.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { streamingManager } from "./streaming.manager";

const db = useTestDatabase();
const NOW = new Date("2026-06-01T12:00:00.000Z");
const decision = createMockPlaybackDecision({ mode: "direct-stream", videoTranscode: false, audioTranscode: false, reason: "test" });
const sessionIds: string[] = [];

function registerStream(sessionId: string, authSessionId: string | undefined): void {
	sessionIds.push(sessionId);
	streamingManager.registerSession(sessionId, {
		mediaFileId: "media-auth-expiry",
		profileId: "profile-1",
		decision,
		inputPath: "/media/auth-expiry.mkv",
	});
	streamingManager.setSessionContext(sessionId, {
		userId: "user-1",
		authSessionId,
		input: {},
		signature: "sig",
		subtitleLanguage: null,
		subtitlesEnabled: false,
		forcedSubtitlesOnly: false,
		subtitleId: null,
		subtitleStreamIndex: null,
		subtitleType: null,
	});
}

afterEach(async () => {
	await Promise.all(sessionIds.splice(0).map((sessionId) => streamingManager.discardSession(sessionId)));
});

test("natural expiry of an auth session ends its playback stream while a live session and an API-key stream stay", async () => {
	await insertUsers(db.client(), [
		{ id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true },
		{
			id: "user-idle",
			name: "Idle",
			email: "idle@example.com",
			emailVerified: true,
			sessionIdleSeconds: 600,
			sessionLifetimeSeconds: 3_600,
		},
	]);
	await insertSessions(db.client(), [
		{
			id: "auth-live",
			userId: "user-1",
			token: "token-live",
			createdAt: new Date("2026-06-01T11:00:00.000Z"),
			updatedAt: new Date("2026-06-01T11:59:00.000Z"),
			expiresAt: new Date("2026-06-02T12:00:00.000Z"),
		},
		{
			id: "auth-expired",
			userId: "user-1",
			token: "token-expired",
			createdAt: new Date("2026-05-31T12:00:00.000Z"),
			updatedAt: new Date("2026-05-31T12:00:00.000Z"),
			expiresAt: new Date("2026-06-01T11:59:59.000Z"),
		},
		{
			id: "auth-idle",
			userId: "user-idle",
			token: "token-idle",
			createdAt: new Date("2026-06-01T11:30:00.000Z"),
			updatedAt: new Date("2026-06-01T11:45:00.000Z"),
			expiresAt: new Date("2026-06-02T12:00:00.000Z"),
		},
	]);
	registerStream("playback-live", "auth-live");
	registerStream("playback-expired", "auth-expired");
	registerStream("playback-idle", "auth-idle");
	registerStream("playback-api-key", undefined);

	const sweep = await streamingManager.releaseExpiredAuthSessions(NOW.getTime());

	expect(sweep.released).toBe(2);
	// The still-live sign-in is the only tracked one; its stored expiry bounds the next check.
	expect(sweep.nextCheckAt).toBe(new Date("2026-06-02T12:00:00.000Z").getTime());
	expect(streamingManager.getSessionAccess("playback-expired")).toBeUndefined();
	expect(streamingManager.getSessionAccess("playback-idle")).toBeUndefined();
	expect(streamingManager.getTerminatedSession("playback-expired")?.reason).toBe("auth-session-expired");
	expect(streamingManager.getSessionAccess("playback-live")).toEqual({ mediaFileId: "media-auth-expiry", profileId: "profile-1" });
	expect(streamingManager.getSessionAccess("playback-api-key")).toEqual({ mediaFileId: "media-auth-expiry", profileId: "profile-1" });
});

test("the sweep reports the exact moment a stream's sign-in expires, and ends the stream at that tick", async () => {
	await insertUsers(db.client(), [{ id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true }]);
	await insertSessions(db.client(), [
		{
			id: "auth-short",
			userId: "user-1",
			token: "token-short",
			createdAt: new Date("2026-06-01T11:00:00.000Z"),
			updatedAt: new Date("2026-06-01T11:59:00.000Z"),
			expiresAt: new Date("2026-06-01T12:00:10.000Z"),
		},
	]);
	registerStream("playback-short", "auth-short");

	const expiry = new Date("2026-06-01T12:00:10.000Z").getTime();
	const before = await streamingManager.releaseExpiredAuthSessions(NOW.getTime());
	expect(before.released).toBe(0);
	expect(before.nextCheckAt).toBe(expiry);

	// One millisecond before the tracked moment the sign-in is still valid.
	const justBefore = await streamingManager.releaseExpiredAuthSessions(expiry - 1);
	expect(justBefore.released).toBe(0);
	expect(streamingManager.getSessionAccess("playback-short")).toEqual({ mediaFileId: "media-auth-expiry", profileId: "profile-1" });

	// At the tracked moment it is over - the paced sweep never runs a minute past the expiry.
	const atExpiry = await streamingManager.releaseExpiredAuthSessions(expiry);
	expect(atExpiry.released).toBe(1);
	expect(streamingManager.getSessionAccess("playback-short")).toBeUndefined();
	expect(streamingManager.getTerminatedSession("playback-short")?.reason).toBe("auth-session-expired");
});
