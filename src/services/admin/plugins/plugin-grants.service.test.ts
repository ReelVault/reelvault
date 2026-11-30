import { afterEach, expect, test } from "bun:test";
import type { PluginManifest } from "@reelvault/sdk/plugin";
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
const PINNED_HASH = "f1f2d82fabc7c724354eb1d72361e2bf4e8f09c142350c32624ece40ec1e4004";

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
		actions: { approve: { allowed: true }, revoke: { allowed: false, reason: "plugin.consent_not_granted" } },
	});
	expect((await getPluginGrant(PLUGIN_ID, ["plugin.manage"])).currentHash).toBe(PINNED_HASH);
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
	expect(view.actions.revoke).toEqual({ allowed: false, reason: "plugin.consent_not_granted" });
});

test("a grant for different declarations is reported as outdated", async () => {
	stubManifest();
	await pluginGrantsService.approve(
		{ ...consentFromManifest(manifest), permissions: [{ name: "eventHandler", reason: "old reason" }] },
		"admin-1",
	);

	expect((await getPluginGrant(PLUGIN_ID, ["plugin.manage"])).status).toBe("outdated");
});

test("a v1 plugin without a stored grant needs no administrator consent", async () => {
	const legacyManifest: PluginManifest = {
		id: PLUGIN_ID,
		name: "Legacy fixture",
		version: "1.0.0",
		entry: "./index.mjs",
		capabilities: ["eventHandler"],
	};
	stubManifest(legacyManifest);

	expect((await getPluginGrant(PLUGIN_ID, ["plugin.manage"])).status).toBe("legacy");
});

test("the consent view denies grant actions without the plugin.manage permission", async () => {
	stubManifest();

	expect((await getPluginGrant(PLUGIN_ID, [])).actions).toEqual({
		approve: { allowed: false, reason: "permission.denied" },
		revoke: { allowed: false, reason: "permission.denied" },
	});
});
