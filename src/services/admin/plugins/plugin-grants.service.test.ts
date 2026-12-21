import { afterEach, expect, test } from "bun:test";

import { PluginGrantViewSchema } from "@reelvault/sdk/common";
import type { PluginManifest } from "@reelvault/sdk/plugin";
import { Value } from "@sinclair/typebox/value";

import { pluginManager } from "@/plugins/lifecycle/plugin.manager";
import { consentFromManifest, pluginGrantsService } from "@/services/plugins/plugin-grants.service";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { approvePluginGrant, getPluginGrant, revokePluginGrant } from "./plugin-grants.service";

useTestDatabase();

const PLUGIN_ID = "org.example.consent";
const manifest: PluginManifest = {
	id: PLUGIN_ID,
	name: "Consent fixture",
	version: "1.0.0",
	entry: "./index.mjs",
	capabilities: ["eventHandler", "storage"],
	apiVersion: 2,
	permissions: [
		{ name: "eventHandler", reason: "observe library events" },
		{ name: "storage", reason: "keep plugin state" },
	],
};
const PINNED_HASH = "bcdd89474564284b0a8df5aee2e9f369d852c53fa1f67e3c7c3d85ac1fde75c9";

const stubs: Array<{ restore(): void }> = [];
afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
});

function stubManifest(value: PluginManifest = manifest): void {
	stubs.push(stubMethod(pluginManager, "getDeclaredConsent", async () => consentFromManifest(value)));
	stubs.push(stubMethod(pluginManager, "reload", async () => undefined));
	stubs.push(stubMethod(pluginManager, "unload", async () => undefined));
}

test("the consent view reports permissions, reasons and the current hash before approval", async () => {
	stubManifest();

	expect(await getPluginGrant(PLUGIN_ID, ["plugin.manage"])).toMatchObject({
		pluginId: PLUGIN_ID,
		apiVersion: 2,
		capabilities: ["eventHandler", "storage"],
		permissions: [
			{ name: "eventHandler", reason: "observe library events" },
			{ name: "storage", reason: "keep plugin state" },
		],
		status: "consent_required",
		grant: null,
		actions: { approve: { allowed: true }, revoke: { allowed: false, code: "plugin.consent_not_granted" } },
	});
	expect((await getPluginGrant(PLUGIN_ID, ["plugin.manage"])).currentHash).toBe(PINNED_HASH);
});

test("the consent view carries the hashed manifest scope", async () => {
	const scopedManifest: PluginManifest = {
		...manifest,
		hosts: ["api.example.com"],
		quotas: { httpRequestsPerMinute: 30 },
		csp: { "img-src": ["https://cdn.example.com"] },
		contributes: {
			routes: [{ method: "GET", path: "/search", access: "user" }],
			providers: [{ id: "tmdb", kind: "metadata" }],
			operations: [{ id: "search.query", phase: "around", priority: 10 }],
		},
	};
	stubManifest(scopedManifest);

	const view = await getPluginGrant(PLUGIN_ID, ["plugin.manage"]);

	expect(view.scope).toEqual({
		hosts: ["api.example.com"],
		quotas: { httpRequestsPerMinute: 30 },
		routes: [{ method: "GET", path: "/search", access: "user" }],
		providers: [{ id: "tmdb", kind: "metadata" }],
		operations: [{ id: "search.query", phase: "around", priority: 10 }],
		csp: { "img-src": ["https://cdn.example.com"] },
	});
	expect(Value.Check(PluginGrantViewSchema, view)).toBe(true);
});

test("the consent view reports empty scope collections for a manifest without declarations", async () => {
	stubManifest();

	const view = await getPluginGrant(PLUGIN_ID, ["plugin.manage"]);

	expect(view.scope).toEqual({ hosts: [], quotas: {}, routes: [], providers: [], operations: [], csp: {} });
	expect(Value.Check(PluginGrantViewSchema, view)).toBe(true);
});

test("approval stores the selected capabilities and reports the plugin as granted", async () => {
	stubManifest();

	const view = await approvePluginGrant(PLUGIN_ID, "admin-1", ["eventHandler"], { actorUserId: "admin-1", permissions: ["plugin.manage"] });

	expect(view.status).toBe("granted");
	expect(view.grant).toMatchObject({ capabilities: ["eventHandler"], approvedBy: "admin-1", legacy: false, revokedAt: null });
	expect((await pluginGrantsService.findByPluginId(PLUGIN_ID))?.capabilities).toEqual(["eventHandler"]);
});

test("revocation withdraws consent and marks the view as revoked", async () => {
	stubManifest();
	await pluginGrantsService.approve(consentFromManifest(manifest), "admin-1");

	const view = await revokePluginGrant(PLUGIN_ID, { actorUserId: "admin-1", permissions: ["plugin.manage"] });

	expect(view.status).toBe("revoked");
	expect(view.grant?.revokedAt).not.toBeNull();
	expect(view.actions.revoke).toEqual({ allowed: false, code: "plugin.consent_not_granted" });
});

test("a grant for different declarations is reported as outdated", async () => {
	stubManifest();
	await pluginGrantsService.approve(
		{ ...consentFromManifest(manifest), permissions: [{ name: "eventHandler", reason: "old reason" }] },
		"admin-1",
	);

	expect((await getPluginGrant(PLUGIN_ID, ["plugin.manage"])).status).toBe("outdated");
});

test("a change to the declared scope marks an approval outdated", async () => {
	const scopedManifest: PluginManifest = {
		...manifest,
		hosts: ["api.example.com"],
		contributes: { routes: [{ method: "GET", path: "/public", access: "public" }] },
	};
	stubManifest(scopedManifest);
	await pluginGrantsService.approve(consentFromManifest(manifest), "admin-1");

	expect((await getPluginGrant(PLUGIN_ID, ["plugin.manage"])).status).toBe("outdated");
});

const legacyManifest: PluginManifest = {
	id: PLUGIN_ID,
	name: "Legacy fixture",
	version: "1.0.0",
	entry: "./index.mjs",
	capabilities: ["eventHandler"],
};

test("a v1 plugin without a stored grant needs no administrator consent", async () => {
	stubManifest(legacyManifest);

	expect((await getPluginGrant(PLUGIN_ID, ["plugin.manage"])).status).toBe("legacy");
});

test("a v1 plugin reports both grant mutations as unavailable", async () => {
	stubManifest(legacyManifest);

	expect((await getPluginGrant(PLUGIN_ID, ["plugin.manage"])).actions).toEqual({
		approve: { allowed: false, code: "plugin.api_version_unsupported" },
		revoke: { allowed: false, code: "plugin.api_version_unsupported" },
	});
});

test("approving a v1 plugin is refused without storing a grant", async () => {
	stubManifest(legacyManifest);

	await expect(
		approvePluginGrant(PLUGIN_ID, "admin-1", ["eventHandler"], { actorUserId: "admin-1", permissions: ["plugin.manage"] }),
	).rejects.toMatchObject({ category: "validation", code: "plugin.api_version_unsupported", params: { version: 1 } });
	expect(await pluginGrantsService.findByPluginId(PLUGIN_ID)).toBeUndefined();
});

test("revoking a v1 plugin leaves its legacy auto-grant active", async () => {
	stubManifest(legacyManifest);
	await pluginGrantsService.grantLegacy(consentFromManifest(legacyManifest));

	await expect(revokePluginGrant(PLUGIN_ID, { actorUserId: "admin-1", permissions: ["plugin.manage"] })).rejects.toMatchObject({
		category: "validation",
		code: "plugin.api_version_unsupported",
		params: { version: 1 },
	});
	expect(await pluginGrantsService.findByPluginId(PLUGIN_ID)).toMatchObject({ legacy: true, revokedAt: null });
});

test("the consent view denies grant actions without the plugin.manage permission", async () => {
	stubManifest();

	expect((await getPluginGrant(PLUGIN_ID, [])).actions).toEqual({
		approve: { allowed: false, code: "permission.denied" },
		revoke: { allowed: false, code: "permission.denied" },
	});
});
