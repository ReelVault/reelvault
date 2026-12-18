import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { auth } from "@/integrations/better-auth/better-auth.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { pushDeviceSeed } from "../../../../../tests/helpers/push-devices.fixture";
import {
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
		pluginEventBus.on("delete-test-plugin", "user.deleted", (payload) => {
			deletedEvents.push(payload.userId);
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
	await waitFor(() => deletedEvents.length > 0);
	expect(deletedEvents).toEqual(["victim"]);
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

test("answers 404 for an account that does not exist", async () => {
	const response = await app.handle(deleteUser("missing"));

	expect(response.status).toBe(404);
	expect(await response.json()).toMatchObject({ code: "entity.not_found" });
});
