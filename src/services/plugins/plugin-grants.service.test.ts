import { expect, test } from "bun:test";
import { pluginGrantsRepository } from "@/repositories/plugins/plugin-grants.repository";
import {
	type PluginConsent,
	type PluginConsentScope,
	pluginGrantsService,
	pluginPermissionsHash,
} from "@/services/plugins/plugin-grants.service";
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

// sha256 of the canonical declarations: sorted capabilities, permissions and
// scope, with each permission reduced to its name and reason.
const PINNED_HASH = "6b482cdc759938ca299866f80a0acdd13eaf5fdb6f9bd1efabd7617e5a2b752b";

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

const scope: PluginConsentScope = {
	hosts: ["a.example.com", "b.example.com"],
	quotas: { httpRequestsPerMinute: 10 },
	routes: [{ method: "GET", path: "/public", access: "user" }],
	providers: [{ id: "search", kind: "search" }],
	operations: [{ id: "beforeSearch", phase: "before" }],
	csp: { "img-src": ["https://cdn.example.com"] },
};

test("the consent hash pins the declared scope independently of declaration order", () => {
	const scoped: PluginConsent = { ...consent, scope };
	const pinned = pluginPermissionsHash(scoped);

	expect(pinned).not.toBe(PINNED_HASH);
	expect(pluginPermissionsHash({ ...scoped, scope: { ...scope, hosts: [...scope.hosts].toReversed() } })).toBe(pinned);
	expect(pluginPermissionsHash({ ...scoped, scope: { ...scope, hosts: ["evil.example.com", "b.example.com"] } })).not.toBe(pinned);
	expect(
		pluginPermissionsHash({ ...scoped, scope: { ...scope, routes: [{ method: "GET", path: "/public", access: "public" }] } }),
	).not.toBe(pinned);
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
