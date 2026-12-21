import { afterEach, describe, expect, test } from "bun:test";

import { getOrSetSession, invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";
import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";
import { pushDevicesRepository } from "@/repositories/notifications/push-devices.repository";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { pushDeviceSeed, pushDeviceSeedForSession } from "../../../../tests/helpers/push-devices.fixture";
import { connectSocketDouble, unregisterSocketDoubles } from "../../../../tests/helpers/realtime-socket.helper";
import {
	insertPushDevices,
	insertSessions,
	insertUsers,
	selectAdminAuditLogs,
	selectPushDevices,
	selectSessions,
} from "../../../../tests/helpers/rows.fixture";
import { createMockPlaybackDecision } from "../../../../tests/helpers/streaming.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import {
	endSessionsAfterPasswordChange,
	evictExcessSessions,
	revokeOtherUserSessions,
	revokeUserSession,
	revokeUserSessions,
} from "./session-revocation.service";

const db = useTestDatabase();

const stubs: Array<{ restore(): void }> = [];

function restoreStubs(): void {
	for (const stub of stubs.splice(0)) stub.restore();
}

afterEach(() => {
	restoreStubs();
	unregisterSocketDoubles();
	invalidateSessionCache();
});

async function seedUsers(): Promise<void> {
	await insertUsers(db.client(), [
		{ id: "user-1", name: "Alice", email: "alice@example.test", emailVerified: true },
		{ id: "user-2", name: "Bob", email: "bob@example.test", emailVerified: true },
	]);
}

/** A live playback session started under one auth session, as stream creation registers it. */
function registerPlayback(sessionId: string, userId: string, authSessionId: string): void {
	streamingManager.registerSession(sessionId, {
		mediaFileId: "media-1",
		profileId: `profile-${userId}`,
		decision: createMockPlaybackDecision({ mode: "direct-stream", videoTranscode: false, audioTranscode: false, reason: "test" }),
		inputPath: "/media/a.mkv",
	});
	streamingManager.setSessionContext(sessionId, {
		userId,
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

describe("session revocation", () => {
	test("a revoked user's session is read from the database again on the next request", async () => {
		await seedUsers();
		await insertSessions(db.client(), { id: "s-1", userId: "user-1", token: "token-1", expiresAt: new Date(Date.now() + 60_000) });
		let reads = 0;
		const readSession = () => {
			reads += 1;

			return Promise.resolve(null);
		};
		await getOrSetSession("token-1", readSession);

		await revokeUserSessions(["user-1"]);
		await getOrSetSession("token-1", readSession);

		expect(reads).toBe(2);
		expect(await selectSessions(db.client())).toEqual([]);
	});

	test("ending one session leaves the other sessions of the user in place", async () => {
		await seedUsers();
		await insertSessions(db.client(), { id: "s-1", userId: "user-1", token: "token-1", expiresAt: new Date(Date.now() + 60_000) });
		await insertSessions(db.client(), { id: "s-2", userId: "user-1", token: "token-2", expiresAt: new Date(Date.now() + 60_000) });

		expect(await revokeUserSession("user-1", "s-1")).toBe(true);

		expect((await selectSessions(db.client())).map((row) => row.id)).toEqual(["s-2"]);
	});

	test("ending a session of another user reports nothing revoked and keeps it", async () => {
		await seedUsers();
		await insertSessions(db.client(), { id: "s-2", userId: "user-2", token: "token-2", expiresAt: new Date(Date.now() + 60_000) });

		expect(await revokeUserSession("user-1", "s-2")).toBe(false);

		expect((await selectSessions(db.client())).map((row) => row.id)).toEqual(["s-2"]);
	});
});

describe("per-account session cap", () => {
	test("keeps the newest sessions including the completed login and revokes the oldest with their devices", async () => {
		await seedUsers();
		await insertSessions(db.client(), [
			{
				id: "s-old",
				userId: "user-1",
				token: "token-old",
				createdAt: new Date("2026-01-01T00:00:00Z"),
				expiresAt: new Date(Date.now() + 60_000),
			},
			{
				id: "s-mid",
				userId: "user-1",
				token: "token-mid",
				createdAt: new Date("2026-01-02T00:00:00Z"),
				expiresAt: new Date(Date.now() + 60_000),
			},
			{
				id: "s-new",
				userId: "user-1",
				token: "token-new",
				createdAt: new Date("2026-01-03T00:00:00Z"),
				expiresAt: new Date(Date.now() + 60_000),
			},
		]);
		await insertPushDevices(db.client(), [
			pushDeviceSeedForSession("device-old", "user-1", "ExponentPushToken[old]", "s-old"),
			pushDeviceSeedForSession("device-mid", "user-1", "ExponentPushToken[mid]", "s-mid"),
		]);

		expect(await evictExcessSessions({ userId: "user-1", currentSessionId: "s-new" }, 2)).toBe(1);

		expect((await selectSessions(db.client())).map((row) => row.id).toSorted()).toEqual(["s-mid", "s-new"]);
		expect((await selectPushDevices(db.client())).map((row) => row.id)).toEqual(["device-mid"]);
		await waitFor(async () => (await selectAdminAuditLogs(db.client())).length === 1);
		const [audit] = await selectAdminAuditLogs(db.client());
		expect(audit).toMatchObject({ resourceType: "auth.session_revocation", actorUserId: null });
		expect(JSON.parse(audit?.afterJson ?? "{}")).toEqual({ outcome: "revoked", reason: "session_cap", sessionCount: 1, maxSessions: 2 });
	});
});

describe("session revocation audit trail", () => {
	test("ending one session records a security event without the session token", async () => {
		await seedUsers();
		await insertSessions(db.client(), {
			id: "s-audit",
			userId: "user-1",
			token: "secret-session-token",
			expiresAt: new Date(Date.now() + 60_000),
		});
		const headers = new Headers({
			"x-reelvault-client-ip": "198.51.100.20",
			"x-request-id": "req-session-revoke",
			"user-agent": "audit-test",
		});

		expect(await revokeUserSession("user-1", "s-audit", { actorUserId: "user-1", headers })).toBe(true);
		await waitFor(async () => (await selectAdminAuditLogs(db.client())).length === 1);

		const rows = await selectAdminAuditLogs(db.client());
		expect(rows).toMatchObject([
			{
				resourceType: "auth.session_revocation",
				resourceId: "s-audit",
				actorUserId: "user-1",
				requestId: "req-session-revoke",
				ipAddress: "198.51.100.20",
				userAgent: "audit-test",
			},
		]);
		expect(JSON.parse(rows[0]?.afterJson ?? "{}")).toEqual({
			outcome: "revoked",
			reason: "single_session",
			userId: "user-1",
		});
		expect(JSON.stringify(rows)).not.toContain("secret-session-token");
	});

	test("ending every session records a security event without any session tokens", async () => {
		await seedUsers();
		await insertSessions(db.client(), {
			id: "s-all-audit",
			userId: "user-1",
			token: "another-secret-session-token",
			expiresAt: new Date(Date.now() + 60_000),
		});

		expect(await revokeUserSessions(["user-1"])).toBe(1);
		await waitFor(async () => (await selectAdminAuditLogs(db.client())).length === 1);

		const rows = await selectAdminAuditLogs(db.client());
		expect(rows).toMatchObject([{ resourceType: "auth.session_revocation", resourceId: "user-1" }]);
		expect(JSON.parse(rows[0]?.afterJson ?? "{}")).toEqual({
			outcome: "revoked",
			reason: "all_sessions",
			sessionCount: 1,
		});
		expect(JSON.stringify(rows)).not.toContain("another-secret-session-token");
	});
});

describe("playback of revoked users", () => {
	test("ending every session of a user also ends the playback sessions that user started", async () => {
		await seedUsers();
		const decision = createMockPlaybackDecision({ mode: "direct-stream", videoTranscode: false, audioTranscode: false, reason: "test" });
		for (const [sessionId, userId] of [
			["revoke-playback-1", "user-1"],
			["revoke-playback-2", "user-2"],
		] as const) {
			streamingManager.registerSession(sessionId, {
				mediaFileId: "media-1",
				profileId: `profile-${userId}`,
				decision,
				inputPath: "/media/a.mkv",
			});
			streamingManager.setSessionContext(sessionId, {
				userId,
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

		await revokeUserSessions(["user-1"]);

		expect(streamingManager.getSessionAccess("revoke-playback-1")).toBeUndefined();
		expect(streamingManager.getSessionAccess("revoke-playback-2")).toEqual({ mediaFileId: "media-1", profileId: "profile-user-2" });
		await streamingManager.discardSession("revoke-playback-2");
	});

	test("ending one session ends only the playback started under that session", async () => {
		await seedUsers();
		await insertSessions(db.client(), [
			{ id: "s-1", userId: "user-1", token: "token-1", expiresAt: new Date(Date.now() + 60_000) },
			{ id: "s-2", userId: "user-1", token: "token-2", expiresAt: new Date(Date.now() + 60_000) },
		]);
		registerPlayback("revoke-one-playback-1", "user-1", "s-1");
		registerPlayback("revoke-one-playback-2", "user-1", "s-2");
		registerPlayback("revoke-one-playback-3", "user-2", "s-3");

		try {
			expect(await revokeUserSession("user-1", "s-1")).toBe(true);

			expect(streamingManager.getSessionAccess("revoke-one-playback-1")).toBeUndefined();
			expect(streamingManager.getSessionAccess("revoke-one-playback-2")).toEqual({ mediaFileId: "media-1", profileId: "profile-user-1" });
			expect(streamingManager.getSessionAccess("revoke-one-playback-3")).toEqual({ mediaFileId: "media-1", profileId: "profile-user-2" });
		} finally {
			await streamingManager.discardSession("revoke-one-playback-2");
			await streamingManager.discardSession("revoke-one-playback-3");
		}
	});

	test("ending one session of another user leaves its playback in place", async () => {
		await seedUsers();
		await insertSessions(db.client(), { id: "s-2", userId: "user-2", token: "token-2", expiresAt: new Date(Date.now() + 60_000) });
		registerPlayback("revoke-foreign-playback", "user-2", "s-2");

		try {
			expect(await revokeUserSession("user-1", "s-2")).toBe(false);

			expect(streamingManager.getSessionAccess("revoke-foreign-playback")).toEqual({
				mediaFileId: "media-1",
				profileId: "profile-user-2",
			});
		} finally {
			await streamingManager.discardSession("revoke-foreign-playback");
		}
	});

	test("ending the other sessions ends their playback and keeps the caller's", async () => {
		await seedUsers();
		await insertSessions(db.client(), [
			{ id: "s-1", userId: "user-1", token: "token-1", expiresAt: new Date(Date.now() + 60_000) },
			{ id: "s-2", userId: "user-1", token: "token-2", expiresAt: new Date(Date.now() + 60_000) },
		]);
		registerPlayback("revoke-others-playback-caller", "user-1", "s-1");
		registerPlayback("revoke-others-playback-other", "user-1", "s-2");

		try {
			await revokeOtherUserSessions({ userId: "user-1", currentSessionId: "s-1" });

			expect(streamingManager.getSessionAccess("revoke-others-playback-caller")).toEqual({
				mediaFileId: "media-1",
				profileId: "profile-user-1",
			});
			expect(streamingManager.getSessionAccess("revoke-others-playback-other")).toBeUndefined();
		} finally {
			await streamingManager.discardSession("revoke-others-playback-caller");
		}
	});

	test("a password change ends the other sessions' playback and leaves the caller's stream", async () => {
		registerPlayback("password-playback-caller", "user-1", "s-1");
		registerPlayback("password-playback-other", "user-1", "s-2");
		registerPlayback("password-playback-stranger", "user-2", "s-3");

		try {
			await endSessionsAfterPasswordChange({ userId: "user-1", currentSessionId: "s-1", endedSessionIds: ["s-1", "s-2"] });

			expect(streamingManager.getSessionAccess("password-playback-caller")).toEqual({
				mediaFileId: "media-1",
				profileId: "profile-user-1",
			});
			expect(streamingManager.getSessionAccess("password-playback-other")).toBeUndefined();
			expect(streamingManager.getSessionAccess("password-playback-stranger")).toEqual({
				mediaFileId: "media-1",
				profileId: "profile-user-2",
			});
		} finally {
			await streamingManager.discardSession("password-playback-caller");
			await streamingManager.discardSession("password-playback-stranger");
		}
	});
});

describe("push devices of ended sessions", () => {
	test("ending every session removes both bound and legacy unbound push devices and keeps other accounts' devices", async () => {
		await seedUsers();
		await insertSessions(db.client(), { id: "s-1", userId: "user-1", token: "token-1", expiresAt: new Date(Date.now() + 60_000) });
		await insertPushDevices(db.client(), [
			pushDeviceSeedForSession("device-bound", "user-1", "ExponentPushToken[device-bound]", "s-1"),
			pushDeviceSeed("device-legacy", "user-1", "ExponentPushToken[device-legacy]"),
			pushDeviceSeed("device-2a", "user-2", "ExponentPushToken[device-2a]"),
		]);

		await revokeUserSessions(["user-1"]);

		expect((await selectPushDevices(db.client())).map((row) => row.id)).toEqual(["device-2a"]);
	});

	test("ending one session removes only the push device bound to that session", async () => {
		await seedUsers();
		await insertSessions(db.client(), [
			{ id: "s-1", userId: "user-1", token: "token-1", expiresAt: new Date(Date.now() + 60_000) },
			{ id: "s-2", userId: "user-1", token: "token-2", expiresAt: new Date(Date.now() + 60_000) },
		]);
		await insertPushDevices(db.client(), [
			pushDeviceSeedForSession("device-1a", "user-1", "ExponentPushToken[device-1a]", "s-1"),
			pushDeviceSeedForSession("device-1b", "user-1", "ExponentPushToken[device-1b]", "s-2"),
			pushDeviceSeed("device-2a", "user-2", "ExponentPushToken[device-2a]"),
		]);

		expect(await revokeUserSession("user-1", "s-1")).toBe(true);

		expect((await selectPushDevices(db.client())).map((row) => row.id)).toEqual(["device-1b", "device-2a"]);
	});

	test("ending a session that belongs to another user keeps the user's push devices", async () => {
		await seedUsers();
		await insertSessions(db.client(), { id: "s-2", userId: "user-2", token: "token-2", expiresAt: new Date(Date.now() + 60_000) });
		await insertPushDevices(db.client(), pushDeviceSeed("device-1a", "user-1", "ExponentPushToken[device-1a]"));

		expect(await revokeUserSession("user-1", "s-2")).toBe(false);

		expect((await selectPushDevices(db.client())).map((row) => row.id)).toEqual(["device-1a"]);
	});
});

describe("ending the other sessions of a user", () => {
	test("keeps the caller's session and its push device, ending the others and removing their devices and legacy unbound rows", async () => {
		await seedUsers();
		await insertSessions(db.client(), [
			{ id: "s-1", userId: "user-1", token: "token-1", expiresAt: new Date(Date.now() + 60_000) },
			{ id: "s-2", userId: "user-1", token: "token-2", expiresAt: new Date(Date.now() + 60_000) },
			{ id: "s-3", userId: "user-2", token: "token-3", expiresAt: new Date(Date.now() + 60_000) },
		]);
		await insertPushDevices(db.client(), [
			pushDeviceSeedForSession("device-current", "user-1", "ExponentPushToken[device-current]", "s-1"),
			pushDeviceSeedForSession("device-other", "user-1", "ExponentPushToken[device-other]", "s-2"),
			pushDeviceSeed("device-legacy", "user-1", "ExponentPushToken[device-legacy]"),
			pushDeviceSeedForSession("device-2a", "user-2", "ExponentPushToken[device-2a]", "s-3"),
		]);

		await revokeOtherUserSessions({ userId: "user-1", currentSessionId: "s-1" });

		expect((await selectSessions(db.client())).map((row) => row.id).toSorted()).toEqual(["s-1", "s-3"]);
		expect((await selectPushDevices(db.client())).map((row) => row.id).toSorted()).toEqual(["device-2a", "device-current"]);
	});

	test("tells the other sessions' sockets they were revoked and leaves the caller's socket open", async () => {
		await seedUsers();
		await insertSessions(db.client(), [
			{ id: "s-1", userId: "user-1", token: "token-1", expiresAt: new Date(Date.now() + 60_000) },
			{ id: "s-2", userId: "user-1", token: "token-2", expiresAt: new Date(Date.now() + 60_000) },
		]);
		const caller = connectSocketDouble("conn-caller", "user-1", "s-1");
		const otherPhone = connectSocketDouble("conn-phone", "user-1", "s-2");

		await revokeOtherUserSessions({ userId: "user-1", currentSessionId: "s-1" });

		expect(otherPhone.eventTypes).toEqual(["auth:session:revoked"]);
		expect(otherPhone.closed).toBe(true);
		expect(caller.eventTypes).toEqual([]);
		expect(caller.closed).toBe(false);
	});

	test("closes an expired other session's socket without sending it the revoked event", async () => {
		await seedUsers();
		await insertSessions(db.client(), [
			{ id: "s-1", userId: "user-1", token: "token-1", expiresAt: new Date(Date.now() + 60_000) },
			{ id: "s-live", userId: "user-1", token: "token-live", expiresAt: new Date(Date.now() + 60_000) },
			{ id: "s-expired", userId: "user-1", token: "token-expired", expiresAt: new Date(Date.now() - 60_000) },
		]);
		const live = connectSocketDouble("conn-live", "user-1", "s-live");
		const expired = connectSocketDouble("conn-expired", "user-1", "s-expired");

		await revokeOtherUserSessions({ userId: "user-1", currentSessionId: "s-1" });

		expect(live.eventTypes).toEqual(["auth:session:revoked"]);
		expect(live.closed).toBe(true);
		expect(expired.eventTypes).toEqual([]);
		expect(expired.closed).toBe(true);
		expect((await selectSessions(db.client())).map((row) => row.id)).toEqual(["s-1"]);
	});
});

describe("revocation notifications", () => {
	test("ending one session sends the revoked event to that session's socket", async () => {
		await seedUsers();
		await insertSessions(db.client(), { id: "s-1", userId: "user-1", token: "token-1", expiresAt: new Date(Date.now() + 60_000) });
		const socket = connectSocketDouble("conn-1", "user-1", "s-1");

		await revokeUserSession("user-1", "s-1");

		expect(socket.eventTypes).toEqual(["auth:session:revoked"]);
	});

	test("ending every session of a user notifies that user's sockets and no others", async () => {
		await seedUsers();
		await insertSessions(db.client(), [
			{ id: "s-1", userId: "user-1", token: "token-1", expiresAt: new Date(Date.now() + 60_000) },
			{ id: "s-2", userId: "user-1", token: "token-2", expiresAt: new Date(Date.now() + 60_000) },
		]);
		const first = connectSocketDouble("conn-1", "user-1", "s-1");
		const second = connectSocketDouble("conn-2", "user-1", "s-2");
		const stranger = connectSocketDouble("conn-3", "user-2", "s-3");

		await revokeUserSessions(["user-1"]);

		expect(first.eventTypes).toEqual(["auth:session:revoked"]);
		expect(second.eventTypes).toEqual(["auth:session:revoked"]);
		expect(stranger.eventTypes).toEqual([]);
	});
});

describe("ending the sessions of a password change", () => {
	test("revokes the other sessions' sockets and leaves the caller's and other accounts' sockets open", async () => {
		const caller = connectSocketDouble("conn-caller", "user-1", "s-1");
		const otherPhone = connectSocketDouble("conn-phone", "user-1", "s-2");
		const stranger = connectSocketDouble("conn-stranger", "user-2", "s-3");

		await endSessionsAfterPasswordChange({ userId: "user-1", currentSessionId: "s-1", endedSessionIds: ["s-1", "s-2"] });

		expect(otherPhone.eventTypes).toEqual(["auth:session:revoked"]);
		expect(otherPhone.closed).toBe(true);
		expect(caller.eventTypes).toEqual([]);
		expect(caller.closed).toBe(false);
		expect(stranger.eventTypes).toEqual([]);
		expect(stranger.closed).toBe(false);
	});

	test("ends the stream of a session that was created after the id list was read, sparing the caller's", async () => {
		registerPlayback("race-playback", "user-1", "s-race");
		registerPlayback("caller-playback", "user-1", "s-1");

		try {
			// `s-race` is missing from the ids: it was created between their read and Better Auth ending it.
			await endSessionsAfterPasswordChange({ userId: "user-1", currentSessionId: "s-1", endedSessionIds: ["s-1"] });

			expect(streamingManager.getSessionAccess("race-playback")).toBeUndefined();
			expect(streamingManager.getSessionAccess("caller-playback")).toEqual({ mediaFileId: "media-1", profileId: "profile-user-1" });
		} finally {
			await streamingManager.discardSession("race-playback");
			await streamingManager.discardSession("caller-playback");
		}
	});

	test("still ends the cached sign-ins and sockets when the push devices cannot be removed", async () => {
		await seedUsers();
		await insertPushDevices(db.client(), pushDeviceSeed("device-1a", "user-1", "ExponentPushToken[device-1a]"));
		let reads = 0;
		const readSession = () => {
			reads += 1;

			return Promise.resolve(null);
		};
		await getOrSetSession("token-2", readSession);
		const caller = connectSocketDouble("conn-caller", "user-1", "s-1");
		const otherPhone = connectSocketDouble("conn-phone", "user-1", "s-2");
		const failure = new Error("push devices unavailable");
		stubs.push(
			stubMethod(pushDevicesRepository, "deleteForUsers", () => {
				throw failure;
			}),
		);

		await expect(endSessionsAfterPasswordChange({ userId: "user-1", currentSessionId: "s-1", endedSessionIds: ["s-2"] })).rejects.toBe(
			failure,
		);

		await getOrSetSession("token-2", readSession);
		expect(reads).toBe(2);
		expect(otherPhone.eventTypes).toEqual(["auth:session:revoked"]);
		expect(otherPhone.closed).toBe(true);
		expect(caller.closed).toBe(false);
		// The failed removal kept the device, so a retry after the failure removes it.
		expect((await selectPushDevices(db.client())).map((row) => row.id)).toEqual(["device-1a"]);

		restoreStubs();
		await endSessionsAfterPasswordChange({ userId: "user-1", currentSessionId: "s-1", endedSessionIds: ["s-2"] });

		expect(await selectPushDevices(db.client())).toEqual([]);
	});

	test("drops the cached sign-in of the ended sessions", async () => {
		let reads = 0;
		const readSession = () => {
			reads += 1;

			return Promise.resolve(null);
		};
		await getOrSetSession("token-2", readSession);

		await endSessionsAfterPasswordChange({ userId: "user-1", currentSessionId: "s-1", endedSessionIds: ["s-2"] });
		await getOrSetSession("token-2", readSession);

		expect(reads).toBe(2);
	});
});

describe("failed push device removal during revocation", () => {
	test("ending every session of a user leaves the sessions in place when the push devices cannot be removed", async () => {
		await seedUsers();
		await insertSessions(db.client(), { id: "s-1", userId: "user-1", token: "token-1", expiresAt: new Date(Date.now() + 60_000) });
		await insertPushDevices(db.client(), pushDeviceSeed("device-1a", "user-1", "ExponentPushToken[device-1a]"));
		const failure = new Error("push devices unavailable");
		stubs.push(
			stubMethod(pushDevicesRepository, "deleteForUsers", () => {
				throw failure;
			}),
		);

		await expect(revokeUserSessions(["user-1"])).rejects.toBe(failure);

		expect((await selectSessions(db.client())).map((row) => row.id)).toEqual(["s-1"]);
		expect((await selectPushDevices(db.client())).map((row) => row.id)).toEqual(["device-1a"]);

		restoreStubs();
		await revokeUserSessions(["user-1"]);

		expect(await selectSessions(db.client())).toEqual([]);
		expect(await selectPushDevices(db.client())).toEqual([]);
	});

	test("ending the other sessions of a user leaves them in place when the push devices cannot be removed", async () => {
		await seedUsers();
		await insertSessions(db.client(), [
			{ id: "s-1", userId: "user-1", token: "token-1", expiresAt: new Date(Date.now() + 60_000) },
			{ id: "s-2", userId: "user-1", token: "token-2", expiresAt: new Date(Date.now() + 60_000) },
		]);
		await insertPushDevices(db.client(), [
			pushDeviceSeedForSession("device-current", "user-1", "ExponentPushToken[device-current]", "s-1"),
			pushDeviceSeedForSession("device-other", "user-1", "ExponentPushToken[device-other]", "s-2"),
		]);
		const failure = new Error("push devices unavailable");
		stubs.push(
			stubMethod(pushDevicesRepository, "deleteOtherForUser", () => {
				throw failure;
			}),
		);

		await expect(revokeOtherUserSessions({ userId: "user-1", currentSessionId: "s-1" })).rejects.toBe(failure);

		expect((await selectSessions(db.client())).map((row) => row.id).toSorted()).toEqual(["s-1", "s-2"]);
		expect((await selectPushDevices(db.client())).map((row) => row.id)).toEqual(["device-current", "device-other"]);

		restoreStubs();
		await revokeOtherUserSessions({ userId: "user-1", currentSessionId: "s-1" });

		expect((await selectSessions(db.client())).map((row) => row.id)).toEqual(["s-1"]);
		expect((await selectPushDevices(db.client())).map((row) => row.id)).toEqual(["device-current"]);
	});

	test("ending one session of a user leaves it in place when its push device cannot be removed", async () => {
		await seedUsers();
		await insertSessions(db.client(), { id: "s-1", userId: "user-1", token: "token-1", expiresAt: new Date(Date.now() + 60_000) });
		await insertPushDevices(db.client(), pushDeviceSeedForSession("device-1a", "user-1", "ExponentPushToken[device-1a]", "s-1"));
		const failure = new Error("push devices unavailable");
		stubs.push(
			stubMethod(pushDevicesRepository, "deleteForSession", () => {
				throw failure;
			}),
		);

		await expect(revokeUserSession("user-1", "s-1")).rejects.toBe(failure);

		expect((await selectSessions(db.client())).map((row) => row.id)).toEqual(["s-1"]);
		expect((await selectPushDevices(db.client())).map((row) => row.id)).toEqual(["device-1a"]);

		restoreStubs();

		expect(await revokeUserSession("user-1", "s-1")).toBe(true);
		expect(await selectSessions(db.client())).toEqual([]);
		expect(await selectPushDevices(db.client())).toEqual([]);
	});
});
