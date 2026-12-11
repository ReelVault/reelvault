import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { adminRoutes } from "@/api/routes/admin/admin.routes";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { PluginOperationStats } from "@/system/extensions/plugin.operation-reliability";
import { pluginOperationBus } from "@/system/extensions/plugin.operations";
import { stubSignedInSession } from "../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";

const permissionModule = await import("@/services/auth/permissions/permission.service");

const db = useTestDatabase();
const app = new Elysia().use(domainErrorsMiddleware).use(adminRoutes);
const stubs: MethodStub[] = [];
const PLUGIN_ID = "org.example.a";

const tracked: PluginOperationStats[] = [
	{
		pluginId: "org.example.b",
		operation: "search.query",
		phase: "after",
		failures: 1,
		lastFailureAt: 30,
		circuitState: "closed",
		skipped: 0,
	},
	{
		pluginId: PLUGIN_ID,
		operation: "search.query",
		phase: "around",
		failures: 5,
		lastFailureAt: 20,
		circuitState: "open",
		skipped: 2,
	},
	{ pluginId: PLUGIN_ID, operation: "search.query", phase: "before", failures: 1, lastFailureAt: 10, circuitState: "open", skipped: 1 },
];

let stats: PluginOperationStats[] = tracked;

beforeEach(async () => {
	stats = tracked;
	await db
		.client()
		.insert(schema.users)
		.values({ id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" });
	stubs.push(
		stubSignedInSession("admin-1", "admin"),
		stubMethod(pluginOperationBus, "getStats", () => stats.map((entry) => ({ ...entry }))),
		stubMethod(pluginOperationBus, "resetCircuit", () => undefined),
	);
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
});

const headers = { authorization: "Bearer admin", "content-type": "application/json" };

test("the stats route rejects an unauthenticated request", async () => {
	const response = await app.handle(new Request("http://localhost/admin/plugins/operations/stats"));

	expect(response.status).toBe(401);
});

test("the stats route returns sorted in-memory counters and an allowed reset decision", async () => {
	const response = await app.handle(new Request("http://localhost/admin/plugins/operations/stats", { headers }));

	expect(response.status).toBe(200);
	const view = await response.json();
	expect(view.stats.map((entry: { pluginId: string; phase: string }) => [entry.pluginId, entry.phase])).toEqual([
		[PLUGIN_ID, "around"],
		[PLUGIN_ID, "before"],
		["org.example.b", "after"],
	]);
	expect(view.stats[0]).toMatchObject({ failures: 5, lastFailureAt: 20, circuitState: "open", skipped: 2, operation: "search.query" });
	expect(view.actions).toEqual({ reset: { allowed: true } });
});

test("the stats route narrows the snapshot to one plugin and caps it", async () => {
	let response = await app.handle(new Request(`http://localhost/admin/plugins/operations/stats?pluginId=${PLUGIN_ID}`, { headers }));
	expect(response.status).toBe(200);
	expect((await response.json()).stats).toHaveLength(2);

	stats = Array.from({ length: 300 }, (_, index) => ({
		pluginId: `org.example.${String(index).padStart(3, "0")}`,
		operation: "search.query" as const,
		phase: "after" as const,
		failures: 1,
		lastFailureAt: index,
		circuitState: "closed" as const,
		skipped: 0,
	}));
	response = await app.handle(new Request("http://localhost/admin/plugins/operations/stats", { headers }));
	expect(response.status).toBe(200);
	expect((await response.json()).stats).toHaveLength(256);
});

test("the reset route clears one operation's circuits and audits the actor", async () => {
	const response = await app.handle(
		new Request(`http://localhost/admin/plugins/operations/${PLUGIN_ID}/reset`, {
			method: "POST",
			headers,
			body: JSON.stringify({ operation: "search.query" }),
		}),
	);

	expect(response.status).toBe(200);
	expect((await response.json()).actions).toEqual({ reset: { allowed: true } });
	expect(stubs[2]?.calls).toEqual([[PLUGIN_ID, "search.query"]]);
	const audits = await databaseFactory.getClient().select().from(schema.adminAuditLogs).all();
	expect(audits).toContainEqual(
		expect.objectContaining({
			action: "update",
			resourceType: "plugin_operations",
			resourceId: PLUGIN_ID,
			actorUserId: "admin-1",
		}),
	);
	expect(audits[0]?.afterJson).toContain("search.query");
});

test("the reset route clears every circuit of the plugin when no operation is given", async () => {
	const response = await app.handle(
		new Request(`http://localhost/admin/plugins/operations/${PLUGIN_ID}/reset`, {
			method: "POST",
			headers,
			body: JSON.stringify({}),
		}),
	);

	expect(response.status).toBe(200);
	expect(stubs[2]?.calls).toEqual([[PLUGIN_ID, undefined]]);
});

test("the stats route exposes the server's denial when plugin.manage is missing", async () => {
	const permissions = spyOn(permissionModule, "getPermissions").mockReturnValue([]);
	try {
		const response = await app.handle(new Request("http://localhost/admin/plugins/operations/stats", { headers }));

		expect(response.status).toBe(200);
		expect((await response.json()).actions).toEqual({ reset: { allowed: false, reason: "permission.denied" } });
	} finally {
		permissions.mockRestore();
	}
});

test("the reset route refuses an actor without plugin.manage and records no audit", async () => {
	const permissions = spyOn(permissionModule, "getPermissions").mockReturnValue([]);
	try {
		const response = await app.handle(
			new Request(`http://localhost/admin/plugins/operations/${PLUGIN_ID}/reset`, {
				method: "POST",
				headers,
				body: JSON.stringify({}),
			}),
		);

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({ code: "plugin.operations_reset_denied" });
		expect(stubs[2]?.calls).toEqual([]);
		expect(await databaseFactory.getClient().select().from(schema.adminAuditLogs).all()).toEqual([]);
	} finally {
		permissions.mockRestore();
	}
});

test("the reset route rejects an unknown operation with a stable validation code", async () => {
	const response = await app.handle(
		new Request(`http://localhost/admin/plugins/operations/${PLUGIN_ID}/reset`, {
			method: "POST",
			headers,
			body: JSON.stringify({ operation: "unknown.operation" }),
		}),
	);

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_request" });
});
