import { afterEach, beforeEach, expect, test } from "bun:test";

import { rejectPluginHook } from "@reelvault/sdk/plugin";
import { eq } from "drizzle-orm";
import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { auth } from "@/integrations/better-auth/better-auth.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { pluginHookBus } from "@/system/extensions/plugin.hooks";

import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { pushDeviceSeed } from "../../../../../tests/helpers/push-devices.fixture";
import {
	insertAdminAuditLogs,
	insertProfiles,
	insertPushDevices,
	insertSessions,
	insertUsers,
	selectAdminAuditLogs,
	selectProfiles,
	selectPushDevices,
	selectSessions,
	selectUsers,
} from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../../tests/helpers/wait.helper";
import { adminUsersRoutes } from "./admin-users.routes";

const ADMIN_HEADERS = { authorization: "Bearer admin", "content-type": "application/json" };
const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminUsersRoutes);
const stubs: MethodStub[] = [];
const eventUnsubscribers: Array<() => void> = [];

function deleteUser(userId: string): Request {
	return new Request(`http://localhost/admin/users/${userId}`, { method: "DELETE", headers: ADMIN_HEADERS });
}

beforeEach(async () => {
	await insertUsers(db.client(), {
		id: "actor-admin",
		name: "Actor",
		email: "actor@example.com",
		emailVerified: true,
		role: "admin",
	});
	stubs.push(
		stubMethod(auth.api, "getSession", async () => ({
			user: {
				id: "actor-admin",
				name: "Actor",
				email: "actor@example.com",
				emailVerified: true,
				role: "admin" as const,
				banned: false,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			session: { id: "actor-session" },
		})),
	);
});

afterEach(() => {
	for (const unsubscribe of eventUnsubscribers.splice(0)) unsubscribe();
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

test("deleting an account removes its sessions, devices and profiles and announces it once", async () => {
	await insertUsers(db.client(), { id: "victim", name: "Victim", email: "victim@example.com", emailVerified: true });
	await insertProfiles(db.client(), { id: "victim-profile", userId: "victim", name: "Main" });
	await insertSessions(db.client(), {
		id: "victim-session",
		userId: "victim",
		token: "victim-token",
		expiresAt: new Date("2027-01-01T00:00:00Z"),
	});
	await insertPushDevices(db.client(), pushDeviceSeed("victim-device", "victim", "ExponentPushToken[victim]"));
	const deletedEvents: string[] = [];
	eventUnsubscribers.push(
		pluginEventBus.on("delete-test-plugin", "profile.deleted", async (payload) => {
			await Promise.resolve();
			deletedEvents.push(`profile:${payload.profileId}`);
		}),
		pluginEventBus.on("delete-test-plugin", "user.deleted", async (payload) => {
			await Promise.resolve();
			deletedEvents.push(`user:${payload.userId}`);
		}),
	);
	stubs.push(
		stubMethod(betterAuthApi, "removeUser", async ({ userId }: { userId: string }) => {
			await db.client().delete(schema.users).where(eq(schema.users.id, userId));
		}),
	);
	const response = await app.handle(deleteUser("victim"));

	expect(response.status).toBe(204);
	expect((await selectUsers(db.client())).map((user) => user.id)).toEqual(["actor-admin"]);
	expect(await selectSessions(db.client())).toEqual([]);
	expect(await selectPushDevices(db.client())).toEqual([]);
	expect(await selectProfiles(db.client())).toEqual([]);
	expect(deletedEvents).toEqual(["profile:victim-profile", "user:victim"]);
	await waitFor(async () =>
		(await selectAdminAuditLogs(db.client())).some((entry) => entry.action === "delete" && entry.resourceType === "user"),
	);
});

test("refuses to delete the caller's own account", async () => {
	const response = await app.handle(deleteUser("actor-admin"));

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "admin.self_delete_forbidden" });
	expect((await selectUsers(db.client())).map((user) => user.id)).toEqual(["actor-admin"]);
});

test("dryRun previews account deletion impact without deleting rows or writing an audit entry", async () => {
	await insertUsers(db.client(), { id: "victim", name: "Victim", email: "victim@example.com", emailVerified: true });
	await insertProfiles(db.client(), { id: "victim-profile", userId: "victim", name: "Main", avatarUrl: "/v1/images/victim-avatar" });
	await insertSessions(db.client(), {
		id: "victim-session",
		userId: "victim",
		token: "victim-token",
		expiresAt: new Date("2027-01-01T00:00:00Z"),
	});

	const response = await app.handle(
		new Request("http://localhost/admin/users/victim?dryRun=true", { method: "DELETE", headers: ADMIN_HEADERS }),
	);

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ dryRun: true, profiles: 1, sessions: 1, files: 1, pluginRefusals: 0 });
	expect((await selectUsers(db.client())).map((user) => user.id)).toContain("victim");
	expect((await selectProfiles(db.client())).map((profile) => profile.id)).toContain("victim-profile");
	expect((await selectSessions(db.client())).map((session) => session.id)).toContain("victim-session");
	expect(await selectAdminAuditLogs(db.client())).toEqual([]);
});

test("dryRun previews a plugin refusal count without deleting the account", async () => {
	await insertUsers(db.client(), { id: "victim", name: "Victim", email: "victim@example.com", emailVerified: true });
	eventUnsubscribers.push(
		pluginHookBus.register("refuse-preview-plugin", "beforeUserDelete", () => {
			rejectPluginHook("This account is in use");
		}),
	);

	const response = await app.handle(
		new Request("http://localhost/admin/users/victim?dryRun=true", { method: "DELETE", headers: ADMIN_HEADERS }),
	);

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ dryRun: true, profiles: 0, sessions: 0, files: 0, pluginRefusals: 1 });
	expect((await selectUsers(db.client())).map((user) => user.id)).toContain("victim");
});

test("dryRun previews profile deletion impact without deleting the profile", async () => {
	await insertUsers(db.client(), { id: "victim", name: "Victim", email: "victim@example.com", emailVerified: true });
	await insertProfiles(db.client(), { id: "victim-profile", userId: "victim", name: "Main", avatarUrl: "/v1/images/victim-avatar" });

	const response = await app.handle(
		new Request("http://localhost/admin/users/victim/profiles/victim-profile?dryRun=true", {
			method: "DELETE",
			headers: ADMIN_HEADERS,
		}),
	);

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ dryRun: true, profiles: 1, sessions: 0, files: 1, pluginRefusals: 0 });
	expect((await selectProfiles(db.client())).map((profile) => profile.id)).toContain("victim-profile");
});

test("deleting an account clears non-audit user references while keeping audit attribution", async () => {
	const now = new Date();
	await insertUsers(db.client(), [
		{ id: "victim", name: "Victim", email: "victim@example.com", emailVerified: true },
		{ id: "impersonated", name: "Other", email: "other@example.com", emailVerified: true },
	]);
	await insertSessions(db.client(), {
		id: "impersonated-session",
		userId: "impersonated",
		token: "impersonated-token",
		impersonatedBy: "victim",
		expiresAt: new Date("2027-01-01T00:00:00Z"),
	});
	await db.client().insert(schema.systemSettings).values({
		key: "stream.maxSessions",
		value: "5",
		lastModifiedBy: "victim",
		createdAt: now,
		updatedAt: now,
	});
	await db.client().insert(schema.pluginGrants).values({
		pluginId: "org.example.keep-grant",
		capabilities: [],
		permissionsHash: "hash",
		approvedAt: now,
		approvedBy: "victim",
		createdAt: now,
		updatedAt: now,
	});
	await db
		.client()
		.insert(schema.registrationInvites)
		.values({
			id: "invite-1",
			tokenHash: "invite-hash",
			expiresAt: new Date("2027-01-01T00:00:00Z"),
			createdByUserId: "victim",
			consumedByUserId: "victim",
			createdAt: now,
			updatedAt: now,
		});
	await db.client().insert(schema.updateHistory).values({
		id: "update-1",
		actorUserId: "victim",
		action: "install",
		target: "server",
		status: "succeeded",
		toVersion: "2.0.0",
		startedAt: now,
	});
	await insertAdminAuditLogs(db.client(), {
		id: "audit-1",
		action: "update",
		resourceType: "settings",
		actorUserId: "victim",
		createdAt: now,
		updatedAt: now,
	});
	stubs.push(
		stubMethod(betterAuthApi, "removeUser", async ({ userId }: { userId: string }) => {
			await db.client().delete(schema.users).where(eq(schema.users.id, userId));
		}),
	);

	const response = await app.handle(deleteUser("victim"));

	expect(response.status).toBe(204);
	expect(
		(await db.client().select().from(schema.systemSettings).where(eq(schema.systemSettings.key, "stream.maxSessions")))[0],
	).toMatchObject({
		lastModifiedBy: null,
	});
	expect(
		(await db.client().select().from(schema.pluginGrants).where(eq(schema.pluginGrants.pluginId, "org.example.keep-grant")))[0],
	).toMatchObject({
		approvedBy: "deleted",
	});
	expect(
		(await db.client().select().from(schema.registrationInvites).where(eq(schema.registrationInvites.id, "invite-1")))[0],
	).toMatchObject({
		createdByUserId: null,
		consumedByUserId: null,
	});
	expect((await db.client().select().from(schema.updateHistory).where(eq(schema.updateHistory.id, "update-1")))[0]).toMatchObject({
		actorUserId: null,
	});
	expect((await db.client().select().from(schema.sessions).where(eq(schema.sessions.id, "impersonated-session")))[0]).toMatchObject({
		impersonatedBy: null,
	});
	expect((await selectAdminAuditLogs(db.client())).find((row) => row.id === "audit-1")).toMatchObject({ actorUserId: "victim" });
});

test("answers 404 for an account that does not exist", async () => {
	const response = await app.handle(deleteUser("missing"));

	expect(response.status).toBe(404);
	expect(await response.json()).toMatchObject({ code: "entity.not_found" });
});
