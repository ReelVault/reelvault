import { afterEach, beforeEach, expect, test } from "bun:test";
import type { PluginManifest } from "@reelvault/sdk/plugin";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { adminRoutes } from "@/api/routes/admin/admin.routes";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { pluginManager } from "@/plugins/lifecycle/plugin.manager";
import { consentFromManifest, pluginGrantsService } from "@/services/plugins/plugin-grants.service";
import { stubSignedInSession } from "../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";

const db = useTestDatabase();
const app = new Elysia().use(domainErrorsMiddleware).use(adminRoutes);
const stubs: MethodStub[] = [];
const PLUGIN_ID = "org.example.grants";
const manifest: PluginManifest = {
	id: PLUGIN_ID,
	name: "Grant fixture",
	version: "1.0.0",
	entry: "./index.mjs",
	capabilities: ["eventHandler"],
	apiVersion: 2,
	permissions: [{ name: "eventHandler", reason: "observe library events" }],
};

beforeEach(async () => {
	await db
		.client()
		.insert(schema.users)
		.values({ id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" });
	stubs.push(
		stubSignedInSession("admin-1", "admin"),
		stubMethod(pluginManager, "getDeclaredConsent", async () => consentFromManifest(manifest)),
		stubMethod(pluginManager, "reload", async () => undefined),
		stubMethod(pluginManager, "unload", async () => undefined),
	);
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
});

const headers = { authorization: "Bearer admin", "content-type": "application/json" };

test("the plugin grant route rejects an unauthenticated request", async () => {
	const response = await app.handle(new Request(`http://localhost/admin/plugins/${PLUGIN_ID}/grant`));

	expect(response.status).toBe(401);
});

test("the grant route returns the declared reasons, current hash and missing consent", async () => {
	const response = await app.handle(new Request(`http://localhost/admin/plugins/${PLUGIN_ID}/grant`, { headers }));

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		pluginId: PLUGIN_ID,
		permissions: [{ name: "eventHandler", reason: "observe library events" }],
		status: "consent_required",
		grant: null,
	});
});

test("approving through the admin route stores the grant and audits the actor", async () => {
	const response = await app.handle(
		new Request(`http://localhost/admin/plugins/${PLUGIN_ID}/grant/approve`, {
			method: "POST",
			headers,
			body: JSON.stringify({ capabilities: ["eventHandler"] }),
		}),
	);

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ status: "granted", grant: { approvedBy: "admin-1", legacy: false } });
	expect((await pluginGrantsService.findByPluginId(PLUGIN_ID))?.capabilities).toEqual(["eventHandler"]);
	const audits = await databaseFactory.getClient().select().from(schema.adminAuditLogs).all();
	expect(audits).toContainEqual(
		expect.objectContaining({ action: "update", resourceType: "plugin_grant", resourceId: PLUGIN_ID, actorUserId: "admin-1" }),
	);
});

test("revoking through the admin route withdraws the stored grant", async () => {
	await pluginGrantsService.approve(consentFromManifest(manifest), "admin-1");
	const response = await app.handle(new Request(`http://localhost/admin/plugins/${PLUGIN_ID}/grant/revoke`, { method: "POST", headers }));

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ status: "revoked" });
	expect((await pluginGrantsService.findByPluginId(PLUGIN_ID))?.revokedAt).not.toBeNull();
});
