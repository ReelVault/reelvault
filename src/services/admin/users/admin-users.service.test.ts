import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { rejectPluginHook } from "@reelvault/sdk/plugin";
import { eq } from "drizzle-orm";

import { serverConfig } from "@/config/server/server.config";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { getOrSetSession, invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";
import { sessionsRepository } from "@/repositories/auth/sessions.repository";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { apiKeysService } from "@/services/admin/access/api-keys.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { PLUGIN_HOOK_NAMES, pluginHookBus } from "@/system/extensions/plugin.hooks";

import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { connectSocketDouble, unregisterSocketDoubles } from "../../../../tests/helpers/realtime-socket.helper";
import {
	insertImages,
	insertProfilePolicies,
	insertProfilePreferenceOverrides,
	insertProfiles,
	insertSessions,
	insertUsers,
	selectProfilePreferenceOverrides,
	selectProfiles,
	selectSessions,
	selectUsers,
} from "../../../../tests/helpers/rows.fixture";
import { createMockPlaybackDecision } from "../../../../tests/helpers/streaming.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { revokeSessionsForAdministration } from "./admin-user-sessions.service";
import { adminUsersService } from "./admin-users.service";

const { client } = useTestDatabase();
const stubs: MethodStub[] = [];
const connectionIds: string[] = [];
const ARGON2ID_PREFIX = /^\$argon2id\$/;

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	for (const connectionId of connectionIds.splice(0)) realtimeService.unregister(connectionId);
	unregisterSocketDoubles();
	invalidateSessionCache();
});

/** A live playback session of one user, as stream creation registers it. */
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

/** A realtime connection as the website opens it, capturing the frames it receives. */
function connect(connectionId: string, userId: string, sessionId: string): string[] {
	const messages: string[] = [];
	realtimeService.register({
		connectionId,
		userId,
		sessionId,
		socket: {
			send(message) {
				messages.push(message);

				return 1;
			},
			close() {
				return undefined;
			},
		},
	});
	connectionIds.push(connectionId);

	return messages;
}

beforeEach(async () => {
	invalidateSessionCache();
	await insertUsers(client(), [
		{ id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" },
		{ id: "user-1", name: "User", email: "user@example.com", emailVerified: true },
		{ id: "blocked-1", name: "Blocked", email: "blocked@example.com", emailVerified: true, banned: true, banReason: "spam" },
	]);
});

describe("admin users", () => {
	test("refuses to delete the acting administrator", async () => {
		await expect(adminUsersService.delete("admin-1", { actorUserId: "admin-1", headers: new Headers() })).rejects.toMatchObject({
			category: "forbidden",
			code: "admin.self_delete_forbidden",
		});

		expect((await selectUsers(client())).map((user) => user.id)).toContain("admin-1");
	});

	test("refuses to remove the acting administrator's own role", async () => {
		await expect(
			adminUsersService.update("admin-1", { role: "user" }, { actorUserId: "admin-1", headers: new Headers() }),
		).rejects.toMatchObject({ category: "forbidden", code: "admin.self_demotion_forbidden" });

		const admin = (await selectUsers(client())).find((user) => user.id === "admin-1");
		expect(admin?.role).toBe("admin");
	});

	test("refuses to ban the acting administrator", async () => {
		await expect(
			adminUsersService.update("admin-1", { banned: true }, { actorUserId: "admin-1", headers: new Headers() }),
		).rejects.toMatchObject({ category: "forbidden", code: "admin.self_demotion_forbidden" });
	}, 10_000); // two database round trips: the 5s default is not a bound this test pinned

	test("protects the last administrator from demotion", async () => {
		await expect(
			adminUsersService.update("admin-1", { role: "user" }, { actorUserId: "user-1", headers: new Headers() }),
		).rejects.toMatchObject({ category: "conflict", code: "admin.last_admin_protected" });
	});

	test("protects the last administrator from deletion", async () => {
		await expect(adminUsersService.delete("admin-1", { actorUserId: "user-1", headers: new Headers() })).rejects.toMatchObject({
			category: "conflict",
			code: "admin.last_admin_protected",
		});
	});

	test("a blocked administrator does not shield the last active administrator from demotion", async () => {
		await insertUsers(client(), {
			id: "banned-admin",
			name: "Banned Admin",
			email: "banned-admin@example.com",
			emailVerified: true,
			role: "admin",
			banned: true,
		});

		await expect(
			adminUsersService.update("admin-1", { role: "user" }, { actorUserId: "user-1", headers: new Headers() }),
		).rejects.toMatchObject({ category: "conflict", code: "admin.last_admin_protected" });
	});

	test("refuses a new user whose email already exists", async () => {
		await expect(
			adminUsersService.create(
				{ name: "Duplicate", email: "admin@example.com", password: "password-123", role: "user" },
				{ headers: new Headers() },
			),
		).rejects.toMatchObject({ category: "conflict", code: "admin.user_email_conflict" });
	});

	test("paginates the administration list", async () => {
		const page = await adminUsersService.getAll({ page: 1, limit: 2 });

		expect(page.total).toBe(3);
		expect(page.data).toHaveLength(2);
	});

	test("filters the administration list to blocked users", async () => {
		const page = await adminUsersService.getAll({ status: "blocked" });

		expect(page.total).toBe(1);
		expect(page.data[0]?.id).toBe("blocked-1");
		expect(page.data[0]?.banned).toBe(true);
	});

	test("returns the user and an empty profile list when no profile exists", async () => {
		const result = await adminUsersService.getByIdWithProfiles("user-1");

		expect(result.user).toMatchObject({
			id: "user-1",
			email: "user@example.com",
			role: "user",
			banExpires: null,
			activeSessionCount: 0,
			lastActiveAt: null,
		});
		expect(result.profiles).toEqual([]);
	});

	test("returns the activity of a user with an active session", async () => {
		await insertSessions(client(), {
			id: "session-1",
			userId: "user-1",
			token: "session-token",
			updatedAt: new Date("2026-01-02T03:04:05Z"),
			expiresAt: new Date(Date.now() + 60 * 60_000),
		});

		const user = await adminUsersService.getById("user-1");

		expect(user).toMatchObject({ activeSessionCount: 1, lastActiveAt: "2026-01-02T03:04:05.000Z" });
	});

	test("reports no activity for a user without sessions", async () => {
		const user = await adminUsersService.getById("user-1");

		expect(user).toMatchObject({ activeSessionCount: 0, lastActiveAt: null });
	});

	test("reports a missing user as not found", async () => {
		await expect(adminUsersService.getById("missing")).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
		});
	});
});

describe("admin user mutations", () => {
	test("promotes a user through the auth adapter and returns the stored role", async () => {
		stubs.push(
			stubMethod(betterAuthApi, "setRole", async ({ userId, role }: { userId: string; role: "admin" | "user" }) => {
				await client().update(schema.users).set({ role }).where(eq(schema.users.id, userId));
			}),
		);

		const updated = await adminUsersService.update("user-1", { role: "admin" }, { actorUserId: "admin-1", headers: new Headers() });

		expect(updated.role).toBe("admin");
	});

	test("bans a user and records the reason", async () => {
		stubs.push(stubMethod(realtimeService, "disconnectUser", () => undefined));
		stubs.push(
			stubMethod(betterAuthApi, "banUser", async ({ userId, banReason }: { userId: string; banReason?: string | undefined }) => {
				await client()
					.update(schema.users)
					.set({ banned: true, banReason: banReason ?? null })
					.where(eq(schema.users.id, userId));
			}),
		);

		const updated = await adminUsersService.update(
			"user-1",
			{ banned: true, banReason: "spam" },
			{ actorUserId: "admin-1", headers: new Headers() },
		);

		expect(updated).toMatchObject({ banned: true, banReason: "spam" });
	});

	test("unbans a previously blocked user", async () => {
		stubs.push(
			stubMethod(betterAuthApi, "unbanUser", async ({ userId }: { userId: string }) => {
				await client().update(schema.users).set({ banned: false }).where(eq(schema.users.id, userId));
			}),
		);

		const updated = await adminUsersService.update("blocked-1", { banned: false }, { actorUserId: "admin-1", headers: new Headers() });

		expect(updated.banned).toBe(false);
	});

	test("deletes another user through the auth adapter", async () => {
		stubs.push(
			stubMethod(betterAuthApi, "removeUser", async ({ userId }: { userId: string }) => {
				await client().delete(schema.users).where(eq(schema.users.id, userId));
			}),
		);

		const result = await adminUsersService.delete("blocked-1", { actorUserId: "admin-1", headers: new Headers() });

		expect(result).toEqual({ success: true });
		expect((await selectUsers(client())).map((user) => user.id)).not.toContain("blocked-1");
	});

	test("sets a password and revokes every session of the user", async () => {
		await insertSessions(client(), {
			id: "session-1",
			userId: "user-1",
			token: "session-token",
			expiresAt: new Date(Date.now() + 60 * 60_000),
		});
		stubs.push(stubMethod(realtimeService, "disconnectUser", () => undefined));
		stubs.push(stubMethod(betterAuthApi, "setUserPassword", () => Promise.resolve()));

		const result = await adminUsersService.setPassword("user-1", { newPassword: "new-password-123" }, { headers: new Headers() });

		expect(result).toEqual({ success: true });
		expect(await selectSessions(client())).toEqual([]);
	});

	test("announces a password an administrator set for another user", async () => {
		stubs.push(stubMethod(betterAuthApi, "setUserPassword", () => Promise.resolve()));
		const announced: Array<{ userId: string }> = [];
		const unsubscribe = pluginEventBus.on("password-observer", "user.password-changed", (payload) => {
			announced.push({ userId: payload.userId });
		});
		try {
			await adminUsersService.setPassword("user-1", { newPassword: "new-password-123" }, { headers: new Headers() });
			await waitFor(() => announced.length === 1);
		} finally {
			unsubscribe();
		}

		expect(announced).toEqual([{ userId: "user-1" }]);
	});

	test("creates a user through the auth adapter and reads the stored row", async () => {
		stubs.push(
			stubMethod(betterAuthApi, "createUser", async (input: { name: string; email: string; role?: "admin" | "user" | undefined }) => {
				await insertUsers(client(), {
					id: "created-1",
					name: input.name,
					email: input.email,
					emailVerified: true,
					role: input.role,
				});

				return { user: { id: "created-1" } };
			}),
		);

		const created = await adminUsersService.create(
			{ name: "Created", email: "created@example.com", password: "password-123" },
			{ headers: new Headers() },
		);

		expect(created).toMatchObject({ id: "created-1", name: "Created", email: "created@example.com", role: "user" });
		expect((await selectUsers(client())).find((user) => user.id === "created-1")?.role).toBe("user");
	});
});

describe("admin user password policy", () => {
	test("refuses a common password before calling the auth adapter", async () => {
		let changed = false;
		stubs.push(
			stubMethod(betterAuthApi, "setUserPassword", () => {
				changed = true;

				return Promise.resolve();
			}),
		);

		await expect(adminUsersService.setPassword("user-1", { newPassword: "password123" }, { headers: new Headers() })).rejects.toMatchObject(
			{ category: "validation", code: "auth.weak_password" },
		);
		expect(changed).toBe(false);
	});
});

describe("admin user deletion cleanup", () => {
	test("deleting a user ends the user's playback and closes its sockets at once", async () => {
		registerPlayback("delete-account-playback", "blocked-1", "s-deleted");
		registerPlayback("delete-account-playback-other", "user-1", "s-survivor");
		const socket = connectSocketDouble("conn-deleted-account", "blocked-1", "s-deleted");
		stubs.push(
			stubMethod(betterAuthApi, "removeUser", async ({ userId }: { userId: string }) => {
				await client().delete(schema.users).where(eq(schema.users.id, userId));
			}),
		);

		try {
			const result = await adminUsersService.delete("blocked-1", { actorUserId: "admin-1", headers: new Headers() });

			expect(result).toEqual({ success: true });
			expect(streamingManager.getSessionAccess("delete-account-playback")).toBeUndefined();
			expect(streamingManager.getSessionAccess("delete-account-playback-other")).toEqual({
				mediaFileId: "media-1",
				profileId: "profile-user-1",
			});
			expect(socket.eventTypes).toEqual(["auth:session:revoked"]);
			expect(socket.closed).toBe(true);
		} finally {
			await streamingManager.discardSession("delete-account-playback-other");
		}
	});

	test("a failed session revocation leaves the account in place and is reported", async () => {
		const removed: string[] = [];
		stubs.push(
			stubMethod(betterAuthApi, "removeUser", ({ userId }: { userId: string }) => {
				removed.push(userId);
			}),
		);
		stubs.push(
			stubMethod(sessionsRepository, "deleteForUsers", () => {
				throw new Error("database is locked");
			}),
		);

		const error = await adminUsersService
			.delete("blocked-1", { actorUserId: "admin-1", headers: new Headers() })
			.catch((caughtError: unknown) => caughtError);

		expect(error).toBeInstanceOf(Error);
		expect(removed).toEqual([]);
		expect((await selectUsers(client())).map((user) => user.id)).toContain("blocked-1");
	});

	test("deleting an account drops the cached rows of the profiles its cascade removes", async () => {
		profilesRepository.invalidateAllCached();
		profilePreferencesRepository.invalidateAll();
		await insertProfiles(client(), { id: "profile-1", userId: "blocked-1", name: "Main" });
		await insertProfilePreferenceOverrides(client(), { profileId: "profile-1", key: "language", value: "pl" });
		expect((await profilesRepository.findByPrimaryIdCached("profile-1"))?.id).toBe("profile-1");
		expect(await profilePreferencesRepository.listByProfileId({ profileId: "profile-1" })).toEqual({ language: "pl" });
		stubs.push(
			stubMethod(betterAuthApi, "removeUser", async ({ userId }: { userId: string }) => {
				await client().delete(schema.users).where(eq(schema.users.id, userId));
			}),
		);

		await adminUsersService.delete("blocked-1", { actorUserId: "admin-1", headers: new Headers() });

		expect(await profilesRepository.findByPrimaryIdCached("profile-1")).toBeUndefined();
		expect(await profilePreferencesRepository.listByProfileId({ profileId: "profile-1" })).toEqual({});
	});
});

describe("admin user security mutations", () => {
	test("banning a user revokes their sessions and drops cached auth state", async () => {
		await insertSessions(client(), {
			id: "session-1",
			userId: "user-1",
			token: "token-1",
			expiresAt: new Date("2027-01-01T00:00:00Z"),
		});
		stubs.push(
			stubMethod(betterAuthApi, "banUser", async ({ userId }: { userId: string }) => {
				await client().update(schema.users).set({ banned: true }).where(eq(schema.users.id, userId));
			}),
		);
		let reads = 0;
		const readSession = () => {
			reads += 1;

			return Promise.resolve(null);
		};
		const messages = connect("conn-ban", "user-1", "session-1");
		await getOrSetSession("token-1", readSession);
		const apiKey = await apiKeysService.create({ name: "integration", scope: "full", creatorUserId: "user-1" });
		expect(await apiKeysService.authenticate(apiKey.key)).toMatchObject({ id: apiKey.id });

		const updated = await adminUsersService.update("user-1", { banned: true }, { actorUserId: "admin-1", headers: new Headers() });

		expect(updated.banned).toBe(true);
		expect(await selectSessions(client())).toEqual([]);
		expect(await apiKeysService.authenticate(apiKey.key)).toBeUndefined();
		expect(messages.map((message) => JSON.parse(message).type)).toEqual(["auth:session:revoked"]);
		await getOrSetSession("token-1", readSession);
		expect(reads).toBe(2);
	});

	test("changing a user's role revokes their sessions", async () => {
		await insertSessions(client(), {
			id: "session-1",
			userId: "user-1",
			token: "token-1",
			expiresAt: new Date("2027-01-01T00:00:00Z"),
		});
		stubs.push(
			stubMethod(betterAuthApi, "setRole", async ({ userId, role }: { userId: string; role: "admin" | "user" }) => {
				await client().update(schema.users).set({ role }).where(eq(schema.users.id, userId));
			}),
		);

		const messages = connect("conn-role", "user-1", "session-1");
		const updated = await adminUsersService.update("user-1", { role: "admin" }, { actorUserId: "admin-1", headers: new Headers() });

		expect(updated.role).toBe("admin");
		expect(await selectSessions(client())).toEqual([]);
		expect(messages.map((message) => JSON.parse(message).type)).toEqual(["auth:session:revoked"]);
	});

	test("unbanning a user revokes the sessions left from the ban", async () => {
		await insertSessions(client(), {
			id: "session-1",
			userId: "blocked-1",
			token: "token-1",
			expiresAt: new Date("2027-01-01T00:00:00Z"),
		});
		stubs.push(
			stubMethod(betterAuthApi, "unbanUser", async ({ userId }: { userId: string }) => {
				await client().update(schema.users).set({ banned: false }).where(eq(schema.users.id, userId));
			}),
		);

		const updated = await adminUsersService.update("blocked-1", { banned: false }, { actorUserId: "admin-1", headers: new Headers() });

		expect(updated.banned).toBe(false);
		expect(await selectSessions(client())).toEqual([]);
	});

	test("refuses a block reason when the account is not blocked", async () => {
		await expect(
			adminUsersService.update("user-1", { banReason: "spam" }, { actorUserId: "admin-1", headers: new Headers() }),
		).rejects.toMatchObject({ category: "validation", code: "validation" });
	});

	test("a refused block reason changes nothing: no role write and no session revocation", async () => {
		await insertSessions(client(), {
			id: "session-1",
			userId: "user-1",
			token: "token-1",
			expiresAt: new Date("2027-01-01T00:00:00Z"),
		});
		const roleWrites: string[] = [];
		stubs.push(
			stubMethod(betterAuthApi, "setRole", () => {
				roleWrites.push("setRole");
			}),
		);

		await expect(
			adminUsersService.update("user-1", { role: "admin", banReason: "spam" }, { actorUserId: "admin-1", headers: new Headers() }),
		).rejects.toMatchObject({ category: "validation" });

		expect(roleWrites).toEqual([]);
		expect((await selectUsers(client())).find((user) => user.id === "user-1")?.role).toBe("user");
		expect(await selectSessions(client())).toHaveLength(1);
	});

	test("edits the reason of an already blocked account without re-banning it", async () => {
		await adminUsersService.update("blocked-1", { banReason: "updated reason" }, { actorUserId: "admin-1", headers: new Headers() });

		const blocked = (await selectUsers(client())).find((user) => user.id === "blocked-1");
		expect(blocked?.banReason).toBe("updated reason");
		expect(blocked?.banned).toBe(true);
	});
});

describe("admin user block filter", () => {
	test("treats an elapsed block as active, as sign-in does", async () => {
		await insertUsers(client(), [
			{
				id: "expired-block",
				name: "Expired",
				email: "expired@example.com",
				emailVerified: true,
				banned: true,
				banExpires: new Date("2020-01-01T00:00:00Z"),
			},
			{
				id: "current-block",
				name: "Current",
				email: "current@example.com",
				emailVerified: true,
				banned: true,
				banExpires: new Date("2099-01-01T00:00:00Z"),
			},
		]);

		const blocked = await adminUsersService.getAll({ status: "blocked" });
		const active = await adminUsersService.getAll({ status: "active" });

		expect(blocked.data.map((user) => user.id).toSorted()).toEqual(["blocked-1", "current-block"]);
		expect(active.data.map((user) => user.id).toSorted()).toEqual(["admin-1", "expired-block", "user-1"]);
	});
});

describe("admin user validation", () => {
	test("reports a missing user when setting a password", async () => {
		await expect(
			adminUsersService.setPassword("missing", { newPassword: "new-password-123" }, { headers: new Headers() }),
		).rejects.toMatchObject({ category: "not_found", code: "entity.not_found" });
	});

	test("requires headers to update a user", async () => {
		await expect(adminUsersService.update("user-1", { role: "admin" })).rejects.toMatchObject({
			category: "internal",
			code: "internal",
		});
	});

	test("requires headers to delete a user", async () => {
		await expect(adminUsersService.delete("user-1")).rejects.toMatchObject({
			category: "internal",
			code: "internal",
		});
	});
});

describe("admin user list activity", () => {
	test("includes the active session count of each listed user", async () => {
		await insertSessions(client(), {
			id: "session-1",
			userId: "user-1",
			token: "session-token",
			expiresAt: new Date(Date.now() + 60 * 60_000),
		});

		const page = await adminUsersService.getAll({ status: "active" });

		const user = page.data.find((item) => item.id === "user-1");
		expect(user).toMatchObject({ id: "user-1", activeSessionCount: 1 });
	});

	test("does not count a policy-ended session of a listed user", async () => {
		const now = new Date();
		await client().update(schema.users).set({ sessionIdleSeconds: 3_600 }).where(eq(schema.users.id, "user-1"));
		await insertSessions(client(), {
			id: "session-idle",
			userId: "user-1",
			token: "token-idle",
			createdAt: now,
			updatedAt: new Date(now.getTime() - 2 * 3_600_000),
			expiresAt: new Date(now.getTime() + 3_600_000),
		});

		const page = await adminUsersService.getAll({ status: "active" });

		const user = page.data.find((item) => item.id === "user-1");
		expect(user).toMatchObject({ id: "user-1", activeSessionCount: 0 });
	});
});

describe("admin user sessions", () => {
	test("lists active sessions with ISO timestamps", async () => {
		// SQLite stores whole seconds, so the seed is rounded the same way to keep the
		// expected ISO strings exact.
		const createdAt = new Date(Math.floor((Date.now() - 3_600_000) / 1000) * 1000);
		const updatedAt = new Date(createdAt.getTime() + 30_000);
		const expiresAt = new Date(createdAt.getTime() + 7 * 86_400_000);
		await insertSessions(client(), {
			id: "session-1",
			userId: "user-1",
			token: "token-1",
			ipAddress: "10.0.0.5",
			userAgent: "Test Browser",
			createdAt,
			updatedAt,
			expiresAt,
		});

		const page = await adminUsersService.getSessions("user-1", { page: 1, limit: 10 });

		expect(page.data).toEqual([
			{
				id: "session-1",
				ipAddress: "10.0.0.5",
				userAgent: "Test Browser",
				createdAt: createdAt.toISOString(),
				updatedAt: updatedAt.toISOString(),
				expiresAt: expiresAt.toISOString(),
			},
		]);
	});

	test("drops expired sessions from the list", async () => {
		// A distinct user keeps the page-count cache from the previous test out of this one.
		await insertUsers(client(), {
			id: "expired-user",
			name: "Expired",
			email: "expired@example.com",
			emailVerified: true,
		});
		await insertSessions(client(), {
			id: "session-expired",
			userId: "expired-user",
			token: "token-expired",
			expiresAt: new Date("2020-01-01T00:00:00Z"),
		});

		const page = await adminUsersService.getSessions("expired-user", { page: 1, limit: 10 });

		expect(page.total).toBe(0);
		expect(page.data).toEqual([]);
	});

	test("reports a missing user when listing sessions", async () => {
		await expect(adminUsersService.getSessions("missing", { page: 1, limit: 10 })).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
		});
	});

	test("revokes one session of the user", async () => {
		await insertSessions(client(), {
			id: "session-1",
			userId: "user-1",
			token: "token-1",
			expiresAt: new Date("2027-01-01T00:00:00Z"),
		});

		const result = await adminUsersService.revokeSession("user-1", "session-1", { headers: new Headers() });

		expect(result).toEqual({ success: true });
		expect(await selectSessions(client())).toEqual([]);
	});

	test("refuses to revoke a session owned by another user", async () => {
		await insertSessions(client(), {
			id: "session-1",
			userId: "user-1",
			token: "token-1",
			expiresAt: new Date("2027-01-01T00:00:00Z"),
		});

		await expect(adminUsersService.revokeSession("blocked-1", "session-1", { headers: new Headers() })).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
		});
	});

	test("revokes every session of the listed users", async () => {
		await insertSessions(client(), [
			{ id: "session-1", userId: "user-1", token: "token-1", expiresAt: new Date("2027-01-01T00:00:00Z") },
			{ id: "session-2", userId: "user-1", token: "token-2", expiresAt: new Date("2027-01-02T00:00:00Z") },
			{ id: "session-3", userId: "blocked-1", token: "token-3", expiresAt: new Date("2027-01-03T00:00:00Z") },
		]);

		const result = await revokeSessionsForAdministration({ ids: ["user-1"] }, { headers: new Headers() });

		expect(result).toEqual({
			dryRun: false,
			summary: { ok: 1, failed: 0, skipped: 0 },
			matched: 1,
			affected: 1,
			results: [{ id: "user-1", status: "ok" }],
		});
		expect((await selectSessions(client())).map((session) => session.id)).toEqual(["session-3"]);
	});
});

describe("admin session revocation safety", () => {
	test("refuses to revoke the only administrator's session", async () => {
		await insertSessions(client(), {
			id: "admin-session",
			userId: "admin-1",
			token: "token-admin",
			expiresAt: new Date("2027-01-01T00:00:00Z"),
		});

		await expect(adminUsersService.revokeSession("admin-1", "admin-session", { headers: new Headers() })).rejects.toMatchObject({
			category: "conflict",
			code: "admin.last_admin_protected",
		});
		expect((await selectSessions(client())).map((session) => session.id)).toEqual(["admin-session"]);
	});

	test("revokes an administrator's session while another administrator remains", async () => {
		await insertUsers(client(), { id: "admin-2", name: "Second", email: "second@example.com", emailVerified: true, role: "admin" });
		await insertSessions(client(), {
			id: "admin-session",
			userId: "admin-1",
			token: "token-admin",
			expiresAt: new Date("2027-01-01T00:00:00Z"),
		});

		const result = await adminUsersService.revokeSession("admin-1", "admin-session", { headers: new Headers() });

		expect(result).toEqual({ success: true });
		expect(await selectSessions(client())).toEqual([]);
	});
});

describe("admin user profiles", () => {
	test("creates a profile and stores a hashed PIN", async () => {
		const profile = await adminUsersService.createProfile(
			"user-1",
			{ name: "Kids", pin: "1234", avatarUrl: "https://example.com/kids.png" },
			{ headers: new Headers() },
		);

		expect(profile).toMatchObject({ userId: "user-1", name: "Kids", avatarUrl: "https://example.com/kids.png", hasPin: true });
		const stored = (await selectProfiles(client()))[0];
		expect(stored?.pin).toMatch(ARGON2ID_PREFIX);
	});

	test("creates a profile without a PIN", async () => {
		const profile = await adminUsersService.createProfile("user-1", { name: "Guest" }, { headers: new Headers() });

		expect(profile).toMatchObject({ name: "Guest", avatarUrl: null, hasPin: false });
		expect((await selectProfiles(client()))[0]?.pin).toBeNull();
	});

	test("creates a profile under a policy and refuses an unknown policy id", async () => {
		await insertProfilePolicies(client(), { id: "policy-kids", name: "Kids", rules: { "playback.block": true } });

		const profile = await adminUsersService.createProfile("user-1", { name: "Kids", policyId: "policy-kids" }, { headers: new Headers() });
		await expect(
			adminUsersService.createProfile("user-1", { name: "Other", policyId: "policy-missing" }, { headers: new Headers() }),
		).rejects.toMatchObject({ category: "validation", code: "profile.policy_unknown" });

		expect(profile.policyId).toBe("policy-kids");
		expect((await selectProfiles(client())).map((row) => row.policyId)).toEqual(["policy-kids"]);
	});

	test("refuses a duplicate profile name", async () => {
		await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Main" });

		await expect(adminUsersService.createProfile("user-1", { name: "Main" }, { headers: new Headers() })).rejects.toMatchObject({
			category: "conflict",
			code: "profile.name_conflict",
		});
	});

	test("reports a missing user when creating a profile", async () => {
		await expect(adminUsersService.createProfile("missing", { name: "Main" }, { headers: new Headers() })).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
		});
	});

	test("lists profiles for an existing user", async () => {
		await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Main", avatarUrl: "https://example.com/main.png" });

		const profiles = await adminUsersService.getProfiles("user-1");

		expect(profiles).toHaveLength(1);
		expect(profiles[0]).toMatchObject({ id: "profile-1", userId: "user-1", name: "Main", hasPin: false });
	});

	test("reports a missing user when listing profiles", async () => {
		await expect(adminUsersService.getProfiles("missing")).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
		});
	});

	test("returns mapped profiles beside the user", async () => {
		await insertProfiles(client(), {
			id: "profile-1",
			userId: "user-1",
			name: "Main",
			avatarUrl: "https://example.com/main.png",
			pin: "$argon2id$stored",
		});

		const result = await adminUsersService.getByIdWithProfiles("user-1");

		expect(result.profiles).toMatchObject([
			{ id: "profile-1", userId: "user-1", name: "Main", avatarUrl: "https://example.com/main.png", hasPin: true },
		]);
	});

	test("deletes an owned profile", async () => {
		await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Main" });

		const result = await adminUsersService.deleteProfile("user-1", "profile-1", { headers: new Headers() });

		expect(result).toEqual({ success: true });
		expect(await selectProfiles(client())).toEqual([]);
	});

	test("refuses to delete another user's profile", async () => {
		await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Main" });

		await expect(adminUsersService.deleteProfile("blocked-1", "profile-1", { headers: new Headers() })).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
		});
		expect(await selectProfiles(client())).toHaveLength(1);
	});
});

describe("admin profile deletion cleanup", () => {
	test("deleting a profile ends its streams and leaves the sibling profile's streams playing", async () => {
		await insertProfiles(client(), [
			{ id: "profile-1", userId: "user-1", name: "Main" },
			{ id: "profile-2", userId: "user-1", name: "Second" },
		]);
		const decision = createMockPlaybackDecision({ mode: "direct-stream", videoTranscode: false, audioTranscode: false, reason: "test" });
		for (const [sessionId, profileId] of [
			["admin-delete-profile-stream", "profile-1"],
			["admin-delete-sibling-stream", "profile-2"],
		] as const) {
			streamingManager.registerSession(sessionId, { mediaFileId: "media-1", profileId, decision, inputPath: "/media/a.mkv" });
			streamingManager.setSessionContext(sessionId, {
				userId: "user-1",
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

		try {
			await adminUsersService.deleteProfile("user-1", "profile-1", { headers: new Headers() });

			expect(streamingManager.getSessionAccess("admin-delete-profile-stream")).toBeUndefined();
			expect(streamingManager.getSessionAccess("admin-delete-sibling-stream")).toEqual({ mediaFileId: "media-1", profileId: "profile-2" });
		} finally {
			await streamingManager.discardSession("admin-delete-sibling-stream");
		}
	});
});

describe("admin profile creation", () => {
	test("an administrator creates a profile even when a profile of the account blocks creation", async () => {
		await insertProfilePolicies(client(), { id: "policy-kids", name: "Kids", rules: { "profiles.blockCreation": true } });
		await insertProfiles(client(), { id: "blocked", userId: "user-1", name: "Restricted", policyId: "policy-kids" });

		await adminUsersService.createProfile("user-1", { name: "Guest" }, { headers: new Headers() });

		expect((await selectProfiles(client())).map((profile) => profile.name).toSorted()).toEqual(["Guest", "Restricted"]);
	});

	test("keeps the last administrator protected while profiles exist", async () => {
		await adminUsersService.createProfile("admin-1", { name: "Root" }, { headers: new Headers() });

		await expect(adminUsersService.delete("admin-1", { actorUserId: "user-1", headers: new Headers() })).rejects.toMatchObject({
			category: "conflict",
			code: "admin.last_admin_protected",
		});
	});
});

describe("admin profile updates", () => {
	test("renames an owned profile", async () => {
		await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Main" });

		const updated = await adminUsersService.updateProfile("user-1", "profile-1", { name: "Cinema" }, { headers: new Headers() });

		expect(updated).toMatchObject({ id: "profile-1", name: "Cinema" });
		expect((await selectProfiles(client()))[0]?.name).toBe("Cinema");
	});

	test("refuses a rename to a taken profile name", async () => {
		await insertProfiles(client(), [
			{ id: "profile-1", userId: "user-1", name: "Main" },
			{ id: "profile-2", userId: "user-1", name: "Kids" },
		]);

		await expect(
			adminUsersService.updateProfile("user-1", "profile-1", { name: "Kids" }, { headers: new Headers() }),
		).rejects.toMatchObject({ category: "conflict", code: "profile.name_conflict" });
	});

	test("hashes a new PIN and clears it when emptied", async () => {
		await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Main" });

		const withPin = await adminUsersService.updateProfile("user-1", "profile-1", { pin: "4321" }, { headers: new Headers() });
		expect(withPin.hasPin).toBe(true);
		expect((await selectProfiles(client()))[0]?.pin).toMatch(ARGON2ID_PREFIX);

		const cleared = await adminUsersService.updateProfile("user-1", "profile-1", { pin: "" }, { headers: new Headers() });
		expect(cleared.hasPin).toBe(false);
		expect((await selectProfiles(client()))[0]?.pin).toBeNull();
	});

	test("updates the avatar and clears it", async () => {
		await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Main" });

		const updated = await adminUsersService.updateProfile(
			"user-1",
			"profile-1",
			{ avatarUrl: "https://example.com/main.png" },
			{ headers: new Headers() },
		);
		expect(updated.avatarUrl).toBe("https://example.com/main.png");

		const cleared = await adminUsersService.updateProfile("user-1", "profile-1", { avatarUrl: null }, { headers: new Headers() });
		expect(cleared.avatarUrl).toBeNull();
	});

	test("assigns a policy to an existing profile", async () => {
		await insertProfilePolicies(client(), { id: "policy-kids", name: "Kids", rules: { "playback.block": true } });
		await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Main" });

		await adminUsersService.updateProfile("user-1", "profile-1", { policyId: "policy-kids" }, { headers: new Headers() });

		expect((await selectProfiles(client()))[0]?.policyId).toBe("policy-kids");
	});

	test("keeps the profile and its PIN when no field changes", async () => {
		await insertProfiles(client(), [
			{ id: "profile-1", userId: "user-1", name: "Main", pin: "$argon2id$stored" },
			{ id: "profile-2", userId: "user-1", name: "Kids" },
		]);

		const updated = await adminUsersService.updateProfile("user-1", "profile-1", {}, { headers: new Headers() });

		expect(updated).toMatchObject({ id: "profile-1", name: "Main", hasPin: true });
	});
});

describe("admin profile preferences", () => {
	test("applies preference overrides for an owned profile", async () => {
		await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Main" });

		const preferences = await adminUsersService.updateProfilePreferences(
			"user-1",
			"profile-1",
			{ continueWatchingMinutes: 42, autoplay: true },
			{ headers: new Headers() },
		);

		expect(preferences).toMatchObject({ profileId: "profile-1", continueWatchingMinutes: 42, autoplay: true });
		const stored = await selectProfilePreferenceOverrides(client());
		expect(Object.fromEntries(stored.map((row) => [row.key, row.value]))).toEqual({
			continueWatchingMinutes: "42",
			autoplay: "true",
		});
	});

	test("returns the stored preferences of an owned profile", async () => {
		await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Main" });
		await adminUsersService.updateProfilePreferences("user-1", "profile-1", { continueWatchingMinutes: 42 }, { headers: new Headers() });

		const preferences = await adminUsersService.getProfilePreferences("user-1", "profile-1");

		expect(preferences).toMatchObject({ profileId: "profile-1", continueWatchingMinutes: 42 });
	});

	test("removes the overrides on reset", async () => {
		await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Main" });
		await adminUsersService.updateProfilePreferences("user-1", "profile-1", { continueWatchingMinutes: 42 }, { headers: new Headers() });

		const preferences = await adminUsersService.resetProfilePreferences("user-1", "profile-1", { headers: new Headers() });

		expect(preferences.profileId).toBe("profile-1");
		expect(await selectProfilePreferenceOverrides(client())).toEqual([]);
	});

	test("refuses preferences for another user's profile", async () => {
		await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Main" });

		await expect(
			adminUsersService.updateProfilePreferences("blocked-1", "profile-1", { continueWatchingMinutes: 42 }, { headers: new Headers() }),
		).rejects.toMatchObject({ category: "not_found", code: "entity.not_found" });
	});
});

describe("admin user page size", () => {
	test("uses a default page size of 25 users", async () => {
		const extraUsers = Array.from({ length: 26 }, (_, index) => ({
			id: `extra-${index}`,
			name: `Extra ${index}`,
			email: `extra-${index}@example.com`,
			emailVerified: true,
		}));
		await insertUsers(client(), extraUsers);

		const page = await adminUsersService.getAll({});

		expect(page.total).toBe(29);
		expect(page.limit).toBe(25);
		expect(page.data).toHaveLength(25);
	});
});

describe("last administrator boundary", () => {
	test("allows demoting an administrator when another remains", async () => {
		await insertUsers(client(), {
			id: "admin-2",
			name: "Second Admin",
			email: "admin-2@example.com",
			emailVerified: true,
			role: "admin",
		});
		stubs.push(
			stubMethod(betterAuthApi, "setRole", async ({ userId, role }: { userId: string; role: "admin" | "user" }) => {
				await client().update(schema.users).set({ role }).where(eq(schema.users.id, userId));
			}),
		);

		const updated = await adminUsersService.update("admin-1", { role: "user" }, { actorUserId: "admin-2", headers: new Headers() });

		expect(updated.role).toBe("user");
	});

	test("keeps the last administrator on a role no-op update", async () => {
		const updated = await adminUsersService.update("admin-1", { role: "admin" }, { actorUserId: "user-1", headers: new Headers() });

		expect(updated.role).toBe("admin");
	});

	test("refuses to block the last active administrator", async () => {
		await expect(
			adminUsersService.update("admin-1", { banned: true }, { actorUserId: "user-1", headers: new Headers() }),
		).rejects.toMatchObject({ category: "conflict", code: "admin.last_admin_protected" });

		const admin = (await selectUsers(client())).find((user) => user.id === "admin-1");
		expect(admin?.banned).toBe(false);
	});

	test("does not count a blocked administrator as the one that remains", async () => {
		await insertUsers(client(), {
			id: "admin-2",
			name: "Blocked Admin",
			email: "admin-2@example.com",
			emailVerified: true,
			role: "admin",
			banned: true,
		});

		await expect(
			adminUsersService.update("admin-1", { role: "user" }, { actorUserId: "admin-2", headers: new Headers() }),
		).rejects.toMatchObject({ code: "admin.last_admin_protected" });
	});
});

describe("admin session policy updates", () => {
	test("stores per-user limits in the row returned to the administrator", async () => {
		const updated = await adminUsersService.update(
			"user-1",
			{ sessionLifetimeSeconds: 3_600, sessionIdleSeconds: 600 },
			{ actorUserId: "admin-1", headers: new Headers() },
		);

		expect(updated).toMatchObject({ sessionLifetimeSeconds: 3_600, sessionIdleSeconds: 600 });
		const rows = await selectUsers(client());
		expect(rows.find((row) => row.id === "user-1")).toMatchObject({ sessionLifetimeSeconds: 3_600, sessionIdleSeconds: 600 });
	});

	test("refuses an idle timeout longer than the account lifetime", async () => {
		await expect(
			adminUsersService.update(
				"user-1",
				{ sessionLifetimeSeconds: 600, sessionIdleSeconds: 1_200 },
				{ actorUserId: "admin-1", headers: new Headers() },
			),
		).rejects.toMatchObject({ code: "admin.session_idle_invalid" });
	});

	test("refuses values below the one-minute floor", async () => {
		await expect(
			adminUsersService.update("user-1", { sessionIdleSeconds: 10 }, { actorUserId: "admin-1", headers: new Headers() }),
		).rejects.toMatchObject({ code: "admin.session_idle_invalid" });
	});
});

describe("account deletion plugin hook", () => {
	test("a plugin refusal stops the deletion before any teardown", async () => {
		await insertProfiles(client(), { id: "profile-delete-refused", userId: "user-1", name: "Kids" });
		await insertSessions(client(), {
			id: "session-refused",
			userId: "user-1",
			token: "token-refused",
			expiresAt: new Date(Date.now() + 60_000),
		});
		let seen: unknown;
		const unregister = pluginHookBus.register("refuse-plugin", PLUGIN_HOOK_NAMES.userDelete, ({ candidate }) => {
			seen = candidate;

			return rejectPluginHook("This account is in use");
		});
		try {
			await expect(adminUsersService.delete("user-1", { actorUserId: "admin-1", headers: new Headers() })).rejects.toMatchObject({
				category: "forbidden",
				code: "plugin.hook_rejected",
				params: { hook: "beforeUserDelete", plugin: "refuse-plugin" },
			});
		} finally {
			unregister();
		}

		expect(seen).toEqual({
			userId: "user-1",
			email: "user@example.com",
			name: "User",
			role: "user",
			profiles: [{ id: "profile-delete-refused", name: "Kids" }],
		});
		expect((await selectUsers(client())).map((user) => user.id)).toContain("user-1");
		expect((await selectProfiles(client())).map((profile) => profile.id)).toContain("profile-delete-refused");
		expect((await selectSessions(client())).map((session) => session.id)).toContain("session-refused");
	});

	test("an accepting plugin hook sees a frozen candidate and the deletion proceeds", async () => {
		await insertProfiles(client(), { id: "profile-delete-accepted", userId: "user-1", name: "Main" });
		let frozen: boolean[] = [];
		const unregister = pluginHookBus.register("accept-plugin", PLUGIN_HOOK_NAMES.userDelete, ({ candidate }) => {
			frozen = [Object.isFrozen(candidate), Object.isFrozen(candidate.profiles), Object.isFrozen(candidate.profiles[0])];

			return undefined;
		});
		stubs.push(
			stubMethod(betterAuthApi, "removeUser", async ({ userId }: { userId: string }) => {
				await client().delete(schema.users).where(eq(schema.users.id, userId));
			}),
		);
		let result: { success: boolean };
		try {
			result = await adminUsersService.delete("user-1", { actorUserId: "admin-1", headers: new Headers(), sessionId: "admin-session" });
		} finally {
			unregister();
		}

		expect(result).toEqual({ success: true });
		expect(frozen).toEqual([true, true, true]);
		expect((await selectUsers(client())).map((user) => user.id)).not.toContain("user-1");
	});
});

describe("two administrators changing each other at the same moment", () => {
	test("leaves one administrator when each demotes the other", async () => {
		await insertUsers(client(), { id: "admin-2", name: "Second", email: "second@example.com", emailVerified: true, role: "admin" });
		stubs.push(
			stubMethod(betterAuthApi, "setRole", async ({ userId, role }: { userId: string; role: "admin" | "user" }) => {
				// The auth adapter is the slow step between the last-administrator check and the write.
				await Bun.sleep(20);
				await client().update(schema.users).set({ role }).where(eq(schema.users.id, userId));
			}),
		);

		const outcomes = await Promise.allSettled([
			adminUsersService.update("admin-2", { role: "user" }, { actorUserId: "admin-1", headers: new Headers() }),
			adminUsersService.update("admin-1", { role: "user" }, { actorUserId: "admin-2", headers: new Headers() }),
		]);

		const administrators = (await selectUsers(client())).filter((user) => user.role === "admin");
		expect(administrators).toHaveLength(1);
		expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);
	});
});

describe("admin user activity policy", () => {
	test("does not count a session the account policy already ended in the detail view", async () => {
		const now = new Date();
		await client().update(schema.users).set({ sessionIdleSeconds: 3_600 }).where(eq(schema.users.id, "user-1"));
		await insertSessions(client(), {
			id: "session-idle",
			userId: "user-1",
			token: "token-idle",
			createdAt: now,
			updatedAt: new Date(now.getTime() - 2 * 3_600_000),
			expiresAt: new Date(now.getTime() + 3_600_000),
		});

		const user = await adminUsersService.getById("user-1");

		expect(user).toMatchObject({ activeSessionCount: 0 });
	});
});

describe("admin user deletion file cleanup", () => {
	test("reaps the deleted account's files instead of leaving them to the daily sweeps", async () => {
		const avatarPath = join(serverConfig.paths.images, "profiles", "avatar-deleted-account.webp");
		mkdirSync(dirname(avatarPath), { recursive: true });
		writeFileSync(avatarPath, Buffer.from([1, 2, 3]));
		const old = new Date(Date.now() - 3_600_000);
		utimesSync(avatarPath, old, old);
		await insertImages(client(), {
			id: "avatar-deleted-account",
			stableKey: "profile:profile-deleted-account:avatar",
			localPath: avatarPath,
			contentType: "image/webp",
		});
		await insertProfiles(client(), {
			id: "profile-deleted-account",
			userId: "blocked-1",
			name: "Blocked",
			avatarUrl: "/v1/images/avatar-deleted-account",
		});
		// The auth adapter is the only piece the test database cannot answer for.
		stubs.push(
			stubMethod(betterAuthApi, "removeUserRecord", async (userId: string) => {
				await client().delete(schema.users).where(eq(schema.users.id, userId));
			}),
		);

		await adminUsersService.delete("blocked-1", { actorUserId: "admin-1", headers: new Headers() });

		expect(existsSync(avatarPath)).toBe(false);
	});
});

describe("admin user session policy", () => {
	test("hides a session the account policy already ended", async () => {
		const now = new Date();
		await client().update(schema.users).set({ sessionIdleSeconds: 3_600 }).where(eq(schema.users.id, "user-1"));
		await insertSessions(client(), {
			id: "session-idle",
			userId: "user-1",
			token: "token-idle",
			createdAt: now,
			updatedAt: new Date(now.getTime() - 2 * 3_600_000),
			expiresAt: new Date(now.getTime() + 3_600_000),
		});

		const page = await adminUsersService.getSessions("user-1", { page: 1, limit: 10 });

		expect(page.total).toBe(0);
		expect(page.data).toEqual([]);
	});

	test("reports the account policy's expiry for a listed session", async () => {
		const createdAt = new Date(Math.floor((Date.now() - 30 * 60_000) / 1000) * 1000);
		await client().update(schema.users).set({ sessionLifetimeSeconds: 3_600 }).where(eq(schema.users.id, "user-1"));
		await insertSessions(client(), {
			id: "session-policy",
			userId: "user-1",
			token: "token-policy",
			createdAt,
			updatedAt: createdAt,
			expiresAt: new Date(Date.now() + 7 * 86_400_000),
		});

		const page = await adminUsersService.getSessions("user-1", { page: 1, limit: 10 });

		expect(page.data[0]).toMatchObject({ id: "session-policy", expiresAt: new Date(createdAt.getTime() + 3_600_000).toISOString() });
	});
});
