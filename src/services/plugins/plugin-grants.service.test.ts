import { expect, test } from "bun:test";
import { pluginGrantsRepository } from "@/repositories/plugin-grants.repository";
import { type PluginConsent, pluginGrantsService, pluginPermissionsHash } from "@/services/plugins/plugin-grants.service";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";

useTestDatabase();

const consent: PluginConsent = {
	pluginId: "org.example.pin",
	apiVersion: 2,
	capabilities: ["storage", "eventHandler"],
	permissions: [
		{ name: "eventHandler", reason: "observe events" },
		{ name: "storage", reason: "keep state" },
	],
};

// sha256 of the canonical declarations: sorted capabilities and permissions,
// with each permission reduced to its name and reason.
const PINNED_HASH = "67efdece518309c42d4250457f32d72d546f42404ac61275bfc1172e281a7577";

test("the consent hash ignores declaration order and pins the canonical form", () => {
	expect(pluginPermissionsHash(consent)).toBe(PINNED_HASH);
	expect(
		pluginPermissionsHash({
			...consent,
			capabilities: ["eventHandler", "storage"],
			permissions: [
				{ name: "storage", reason: "keep state" },
				{ name: "eventHandler", reason: "observe events" },
			],
		}),
	).toBe(PINNED_HASH);
	expect(pluginPermissionsHash({ ...consent, permissions: [{ name: "eventHandler", reason: "write events" }] })).not.toBe(PINNED_HASH);
});

test("approving stores the granted capabilities, the hash and the approver in the database", async () => {
	const grant = await pluginGrantsService.approve(consent, "admin-1", ["eventHandler"]);

	expect(grant).toMatchObject({
		pluginId: "org.example.pin",
		capabilities: ["eventHandler"],
		permissionsHash: PINNED_HASH,
		approvedBy: "admin-1",
		legacy: false,
		revokedAt: null,
	});
	const row = await pluginGrantsRepository.findByPluginId("org.example.pin");
	expect(row?.capabilities).toEqual(["eventHandler"]);
	expect(row?.permissionsHash).toBe(PINNED_HASH);
	expect(row?.approvedBy).toBe("admin-1");
});

test("revoking keeps the grant row and re-approval clears the revoke", async () => {
	await pluginGrantsService.approve(consent, "admin-1");
	await pluginGrantsService.revoke("org.example.pin");

	const revoked = await pluginGrantsService.findByPluginId("org.example.pin");
	expect(revoked?.revokedAt).not.toBeNull();
	expect((await pluginGrantsService.findByPluginId("org.example.pin"))?.permissionsHash).toBe(PINNED_HASH);

	await pluginGrantsService.approve(consent, "admin-2");
	expect(await pluginGrantsService.findByPluginId("org.example.pin")).toMatchObject({ approvedBy: "admin-2", revokedAt: null });
});

test("a changed permission reason is stored under a new hash", async () => {
	await pluginGrantsService.approve(consent, "admin-1");
	const changed: PluginConsent = {
		...consent,
		permissions: [
			{ name: "eventHandler", reason: "moderate incoming events" },
			{ name: "storage", reason: "keep state" },
		],
	};
	await pluginGrantsService.upsert(changed, "admin-1", changed.capabilities);

	expect((await pluginGrantsService.findByPluginId("org.example.pin"))?.permissionsHash).not.toBe(PINNED_HASH);
});

test("legacy grants cover every declared capability without an administrator", async () => {
	const legacy: PluginConsent = { ...consent, apiVersion: 1, permissions: [] };
	await pluginGrantsService.grantLegacy(legacy);

	expect(await pluginGrantsService.findByPluginId("org.example.pin")).toMatchObject({
		capabilities: ["storage", "eventHandler"],
		approvedBy: "legacy",
		legacy: true,
		revokedAt: null,
	});
});

test("approval refuses a capability that the manifest does not declare", async () => {
	await expect(pluginGrantsService.approve(consent, "admin-1", ["httpFetch"])).rejects.toMatchObject({
		category: "validation",
		code: "plugin.grant_capability_invalid",
		params: { capability: "httpFetch" },
	});
	expect(await pluginGrantsService.findByPluginId("org.example.pin")).toBeUndefined();
});

test("removing a grant leaves no consent behind", async () => {
	await pluginGrantsService.approve(consent, "admin-1");
	await pluginGrantsService.remove("org.example.pin");

	expect(await pluginGrantsService.findByPluginId("org.example.pin")).toBeUndefined();
});
