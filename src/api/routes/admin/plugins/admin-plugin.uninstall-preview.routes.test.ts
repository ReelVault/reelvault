import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { serverConfig } from "@/config/server/server.config";
import { auth } from "@/integrations/better-auth/better-auth.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { pluginStorageService } from "@/plugins/capabilities/plugin.storage";
import { pluginCatalogService } from "@/plugins/catalog/plugin-catalog.service";
import { pluginManager } from "@/plugins/lifecycle/plugin.manager";
import { pluginBlobData } from "@/services/plugins/plugin-data.service";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { adminPluginRoutes } from "./admin-plugin.routes";

const ADMIN_HEADERS = { authorization: "Bearer admin", "content-type": "application/json" };
const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminPluginRoutes);
const stubs: MethodStub[] = [];
const PLUGIN_ID = "org.example.demo";

function post(body: unknown): Request {
	return new Request(`http://localhost/admin/plugins/${PLUGIN_ID}/uninstall`, {
		method: "POST",
		headers: ADMIN_HEADERS,
		body: JSON.stringify(body),
	});
}

beforeEach(async () => {
	await db.client().insert(schema.users).values({
		id: "plugins-admin",
		name: "plugins-admin",
		email: "plugins-admin@example.com",
		emailVerified: true,
		role: "admin",
	});
	stubs.push(
		stubMethod(auth.api, "getSession", async () => ({
			user: {
				id: "plugins-admin",
				name: "plugins-admin",
				email: "plugins-admin@example.com",
				emailVerified: true,
				role: "admin" as const,
				banned: false,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			session: { id: "session-plugins-admin" },
		})),
		stubMethod(pluginManager, "getInstalledRecords", async () => [
			{
				id: PLUGIN_ID,
				record: { directory: "demo", integrity: "sha256:abc", installedAt: "2026-01-01", source: "catalog", version: "1.0.0" },
			},
		]),
		stubMethod(pluginManager, "getStatus", () => [{ id: PLUGIN_ID }]),
		stubMethod(pluginStorageService, "list", async () => ["theme", "token"]),
		stubMethod(pluginBlobData, "findByPlugin", async () => [{ key: "logo" }]),
	);
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

test("an uninstall preview lists the package directory and stored keys without uninstalling", async () => {
	const uninstall = stubMethod(pluginCatalogService, "uninstallPlugin", () => {
		throw new Error("a dry run must never uninstall a plugin");
	});
	stubs.push(uninstall);

	const response = await app.handle(post({ dryRun: true }));

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		pluginId: PLUGIN_ID,
		dryRun: true,
		directories: [join(serverConfig.paths.plugins, "demo")],
		dataKeys: ["storage:theme", "storage:token", "blob:logo"],
	});
});

test("a real uninstall requires the plugin id as confirmation", async () => {
	const response = await app.handle(post({ confirm: "another.plugin" }));

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "admin.plugin.uninstall_confirmation_required" });
});

test("a confirmed uninstall removes the plugin", async () => {
	stubs.push(stubMethod(pluginCatalogService, "uninstallPlugin", async () => undefined));

	const response = await app.handle(post({ confirm: PLUGIN_ID }));

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ success: true });
});
