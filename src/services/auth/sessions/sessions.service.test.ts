import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";

import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { pushDeviceSeedForSession } from "../../../../tests/helpers/push-devices.fixture";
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
import { sessionResolver } from "./session-resolver.service";
import { sessionsService } from "./sessions.service";

const db = useTestDatabase();
const headers = new Headers({ cookie: "session_token=abc" });
const FAR_FUTURE = new Date("2100-01-01T00:00:00.000Z");

/** Better Auth's revoke needs a signed session cookie; the stub only records the token it was given. */
let revokeStub: MethodStub;
const connectionIds: string[] = [];

beforeEach(async () => {
	await seedSessions();
	revokeStub = stubMethod(betterAuthApi, "revokeSession", () => Promise.resolve());
});

afterEach(() => {
	revokeStub.restore();
	for (const connectionId of connectionIds.splice(0)) realtimeService.unregister(connectionId);
});

/** Ann owns three sessions (one expired); Ben owns one. */
async function seedSessions(): Promise<void> {
	const client = db.client();
	await insertUsers(client, [
		{ id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true },
		{ id: "user-2", name: "Ben", email: "ben@example.com", emailVerified: true },
	]);
	const session = (id: string, userId: string, expiresAt: Date) => ({
		id,
		userId,
		token: `token-${id}`,
		ipAddress: "10.0.0.1",
		userAgent: "Browser",
		createdAt: new Date(Date.now() - 60_000),
		updatedAt: new Date("2026-01-02T00:00:00.000Z"),
		expiresAt,
	});
	await insertSessions(client, [
		session("session-1", "user-1", FAR_FUTURE),
		session("session-2", "user-1", FAR_FUTURE),
		session("session-old", "user-1", new Date("2020-01-01T00:00:00.000Z")),
		session("session-x", "user-2", FAR_FUTURE),
	]);
}

async function sessionIds(): Promise<string[]> {
	const rows = await selectSessions(db.client());

	return rows.map((row) => row.id).toSorted();
}

/** Registers a realtime connection for an auth session and records what the server writes to it. */
function connect(connectionId: string, userId: string, sessionId: string) {
	const messages: string[] = [];
	const closes: Array<{ code: number | undefined; reason: string | undefined }> = [];
	realtimeService.register({
		connectionId,
		userId,
		sessionId,
		socket: {
			send: (message) => {
				messages.push(message);

				return 1;
			},
			close: (code, reason) => {
				closes.push({ code, reason });
			},
		},
	});
	connectionIds.push(connectionId);

	return { messages, closes };
}

function connectSockets() {
	return {
		current: connect("conn-current", "user-1", "session-1"),
		other: connect("conn-other", "user-1", "session-2"),
		stranger: connect("conn-stranger", "user-2", "session-x"),
	};
}

function messageTypes(messages: string[]): string[] {
	return messages.map((message) => JSON.parse(message).type);
}

/** A live playback session started under one auth session, as stream creation registers it. */
function registerPlayback(sessionId: string, authSessionId: string): void {
	streamingManager.registerSession(sessionId, {
		mediaFileId: "media-1",
		profileId: "profile-1",
		decision: createMockPlaybackDecision({ mode: "direct-stream", videoTranscode: false, audioTranscode: false, reason: "test" }),
		inputPath: "/media/a.mkv",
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

describe("SessionsService.list", () => {
	test("lists the caller's unexpired sessions and marks only the current one", async () => {
		const result = await sessionsService.list(headers, "session-1", "user-1");

		expect(Object.fromEntries(result.data.map((session) => [session.id, session.isCurrent]))).toEqual({
			"session-1": true,
			"session-2": false,
		});
	});

	test("hides a session the account's idle policy already ended", async () => {
		const client = db.client();
		await client.update(schema.users).set({ sessionIdleSeconds: 3_600 }).where(eq(schema.users.id, "user-1"));
		await client.update(schema.sessions).set({ updatedAt: new Date() }).where(eq(schema.sessions.userId, "user-1"));
		await client
			.update(schema.sessions)
			.set({ updatedAt: new Date(Date.now() - 2 * 3_600_000) })
			.where(eq(schema.sessions.id, "session-2"));

		const result = await sessionsService.list(headers, "session-1", "user-1");

		expect(result.data.map((session) => session.id)).toEqual(["session-1"]);
		expect(result.total).toBe(1);
	});

	test("reports the account policy's expiry instead of Better Auth's sliding one", async () => {
		const client = db.client();
		const createdAt = new Date(Math.floor((Date.now() - 30 * 60_000) / 1000) * 1000);
		await client.update(schema.users).set({ sessionLifetimeSeconds: 3_600 }).where(eq(schema.users.id, "user-1"));
		await client.update(schema.sessions).set({ createdAt }).where(eq(schema.sessions.id, "session-1"));

		const result = await sessionsService.list(headers, "session-1", "user-1");

		expect(result.data.find((session) => session.id === "session-1")?.expiresAt).toBe(
			new Date(createdAt.getTime() + 3_600_000).toISOString(),
		);
	});
});

describe("SessionsService.revoke audit", () => {
	test("revoking an owned session records a security event without the session token", async () => {
		const requestHeaders = new Headers({
			cookie: "session_token=abc",
			"x-reelvault-client-ip": "198.51.100.30",
			"x-request-id": "req-user-session-revoke",
			"user-agent": "audit-test",
		});

		await expect(sessionsService.revoke("session-2", requestHeaders, "session-1", "user-1")).resolves.toEqual({ success: true });
		await waitFor(async () => (await selectAdminAuditLogs(db.client())).length === 1);

		const rows = await selectAdminAuditLogs(db.client());
		expect(rows).toMatchObject([
			{
				resourceType: "auth.session_revocation",
				resourceId: "session-2",
				actorUserId: "user-1",
				requestId: "req-user-session-revoke",
				ipAddress: "198.51.100.30",
				userAgent: "audit-test",
			},
		]);
		expect(JSON.parse(rows[0]?.afterJson ?? "{}")).toEqual({
			outcome: "revoked",
			reason: "user_revoked",
			userId: "user-1",
		});
		expect(JSON.stringify(rows)).not.toContain("token-session-2");
	});
});

describe("SessionsService.revoke", () => {
	test("refuses to revoke the current session and leaves its socket open", async () => {
		const sockets = connectSockets();

		await expect(sessionsService.revoke("session-1", headers, "session-1", "user-1")).rejects.toMatchObject({
			category: "forbidden",
			code: "auth.current_session_revoke_forbidden",
		});
		expect(revokeStub.calls).toEqual([]);
		expect(sockets.current.closes).toEqual([]);
	});

	test("refuses to revoke another user's session as not found", async () => {
		const sockets = connectSockets();

		await expect(sessionsService.revoke("session-x", headers, "session-1", "user-1")).rejects.toMatchObject({
			category: "not_found",
			code: "auth.session_not_found",
		});
		expect(revokeStub.calls).toEqual([]);
		expect(sockets.stranger.closes).toEqual([]);
	});

	test("revokes the owned session's token through Better Auth and closes only its sockets", async () => {
		const sockets = connectSockets();

		await expect(sessionsService.revoke("session-2", headers, "session-1", "user-1")).resolves.toEqual({ success: true });

		expect(revokeStub.calls).toEqual([[{ token: "token-session-2", headers }]]);
		expect(messageTypes(sockets.other.messages)).toEqual(["auth:session:revoked"]);
		expect(sockets.other.closes).toEqual([{ code: 4001, reason: "Session revoked" }]);
		expect(sockets.current.closes).toEqual([]);
		expect(sockets.stranger.closes).toEqual([]);
	});

	test("revoking the owned session also ends only the playback started under it", async () => {
		registerPlayback("revoke-service-playback-other", "session-2");
		registerPlayback("revoke-service-playback-current", "session-1");

		try {
			await expect(sessionsService.revoke("session-2", headers, "session-1", "user-1")).resolves.toEqual({ success: true });

			expect(streamingManager.getSessionAccess("revoke-service-playback-other")).toBeUndefined();
			expect(streamingManager.getSessionAccess("revoke-service-playback-current")).toEqual({
				mediaFileId: "media-1",
				profileId: "profile-1",
			});
		} finally {
			await streamingManager.discardSession("revoke-service-playback-current");
		}
	});

	test("a revoked token stops resolving on the very next request", async () => {
		invalidateSessionCache();
		let sessionValid = true;
		const getSessionStub = stubMethod(betterAuthApi, "getSession", () => {
			if (!sessionValid) return Promise.resolve(null);

			return Promise.resolve({
				user: {
					id: "user-1",
					name: "Ann",
					email: "ann@example.com",
					emailVerified: true,
					createdAt: new Date(Date.now() - 60_000),
					updatedAt: new Date(Date.now() - 60_000),
					role: "user",
					banned: false,
				},
				session: {
					id: "session-2",
					userId: "user-1",
					expiresAt: FAR_FUTURE,
					createdAt: new Date(Date.now() - 60_000),
					updatedAt: new Date(Date.now() - 60_000),
				},
			});
		});
		const request = new Request("http://localhost/v1/me", {
			headers: { cookie: "better-auth.session_token=token-session-2" },
		});

		try {
			expect((await sessionResolver.fromSessionCookie(request, undefined, undefined, "token-session-2")).user).toMatchObject({
				id: "user-1",
			});

			await sessionsService.revoke("session-2", headers, "session-1", "user-1");
			sessionValid = false;

			expect(await sessionResolver.fromSessionCookie(request, undefined, undefined, "token-session-2")).toEqual({
				user: null,
				session: null,
				profile: null,
			});
		} finally {
			getSessionStub.restore();
			invalidateSessionCache();
		}
	});
});

describe("SessionsService push devices", () => {
	test("revoking another session removes only that session's push device and keeps the account's other devices", async () => {
		await insertPushDevices(db.client(), [
			pushDeviceSeedForSession("device-1a", "user-1", "ExponentPushToken[device-1a]", "session-1"),
			pushDeviceSeedForSession("device-1b", "user-1", "ExponentPushToken[device-1b]", "session-2"),
			pushDeviceSeedForSession("device-2a", "user-2", "ExponentPushToken[device-2a]", "session-x"),
		]);

		await sessionsService.revoke("session-2", headers, "session-1", "user-1");

		expect((await selectPushDevices(db.client())).map((row) => row.id)).toEqual(["device-1a", "device-2a"]);
	});

	test("revoking the other sessions removes their devices and keeps the caller's device and other accounts' devices", async () => {
		await insertPushDevices(db.client(), [
			pushDeviceSeedForSession("device-1a", "user-1", "ExponentPushToken[device-1a]", "session-1"),
			pushDeviceSeedForSession("device-1b", "user-1", "ExponentPushToken[device-1b]", "session-2"),
			pushDeviceSeedForSession("device-2a", "user-2", "ExponentPushToken[device-2a]", "session-x"),
		]);

		await sessionsService.revokeOthers(headers, "session-1", "user-1");

		expect((await selectPushDevices(db.client())).map((row) => row.id).toSorted()).toEqual(["device-1a", "device-2a"]);
	});
});

describe("SessionsService.revokeOthers", () => {
	test("deletes the caller's other sessions and keeps the current one and other users' sessions", async () => {
		await expect(sessionsService.revokeOthers(headers, "session-1", "user-1")).resolves.toEqual({ success: true });

		expect(await sessionIds()).toEqual(["session-1", "session-x"]);
	});

	test("closes the other sockets of the caller and leaves the current session's socket open", async () => {
		const sockets = connectSockets();

		await sessionsService.revokeOthers(headers, "session-1", "user-1");

		expect(sockets.other.closes).toEqual([{ code: 4001, reason: "Session revoked" }]);
		expect(sockets.current.closes).toEqual([]);
		expect(sockets.stranger.closes).toEqual([]);
	});

	test("notifies revoked sockets without telling the current session it was revoked", async () => {
		const sockets = connectSockets();

		await sessionsService.revokeOthers(headers, "session-1", "user-1");

		expect(messageTypes(sockets.other.messages)).toEqual(["auth:session:revoked"]);
		expect(sockets.current.messages).toEqual([]);
		expect(sockets.stranger.messages).toEqual([]);
	});
});

describe("anonymous callers", () => {
	test("refuses list, revoke and revoke-others without a user and deletes nothing", async () => {
		await expect(sessionsService.list(headers, "session-1", undefined)).rejects.toMatchObject({
			category: "unauthorized",
			code: "auth.user_required",
		});
		await expect(sessionsService.revoke("session-2", headers, "session-1", undefined)).rejects.toMatchObject({
			category: "unauthorized",
			code: "auth.user_required",
		});
		await expect(sessionsService.revokeOthers(headers, "session-1", undefined)).rejects.toMatchObject({
			category: "unauthorized",
			code: "auth.user_required",
		});

		expect(await sessionIds()).toEqual(["session-1", "session-2", "session-old", "session-x"]);
	});
});
