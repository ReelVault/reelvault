import { afterEach, expect, test } from "bun:test";
import { type PluginRequestContext, runWithPluginRequestContext } from "@/plugins/lifecycle/host/plugin-request-context.store";
import { profilePolicyRuleRegistry } from "@/services/users/profiles/profile-policy-rules.registry";
import { insertProfilePolicies, insertProfiles, insertUsers } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { pluginProfilePoliciesService } from "./plugin.profile-policies";

const db = useTestDatabase();

afterEach(() => {
	profilePolicyRuleRegistry.unregisterSource("bedtime");
});

const kidRequest: PluginRequestContext = {
	pluginId: "bedtime",
	user: { id: "user-1", role: "user" },
	profileId: "kid",
	isPublic: false,
};

async function seedPolicyProfiles(): Promise<void> {
	await insertUsers(db.client(), { id: "user-1", name: "Parent", email: "parent@example.com", emailVerified: true });
	await insertProfilePolicies(db.client(), { id: "policy-kids", name: "Kids", rules: { "plugin.bedtime.maxMinutes": 45 } });
	await insertProfiles(db.client(), [
		{ id: "kid", userId: "user-1", name: "Kid", policyId: "policy-kids" },
		{ id: "parent", userId: "user-1", name: "Parent" },
	]);
}

test("a plugin rule is stored under the plugin namespace and read for the request profile", async () => {
	const { key } = pluginProfilePoliciesService.defineRule("bedtime", { key: "maxMinutes", type: "number", default: 120, min: 0, max: 600 });
	await seedPolicyProfiles();

	const policy = await runWithPluginRequestContext(kidRequest, () => pluginProfilePoliciesService.getForProfile("kid"));

	expect(key).toBe("plugin.bedtime.maxMinutes");
	expect(policy.rules[key]).toBe(45);
});

test("a plugin request cannot read another profile's policy", async () => {
	await seedPolicyProfiles();

	await expect(runWithPluginRequestContext(kidRequest, () => pluginProfilePoliciesService.getForProfile("parent"))).rejects.toMatchObject({
		category: "forbidden",
		code: "plugin.profile_policy_profile_forbidden",
	});
});

test("a public plugin route cannot read a profile policy", async () => {
	const publicRequest: PluginRequestContext = {
		pluginId: "bedtime",
		user: { id: "", role: "public" },
		isPublic: true,
	};

	await expect(runWithPluginRequestContext(publicRequest, () => pluginProfilePoliciesService.getForProfile("kid"))).rejects.toMatchObject({
		category: "forbidden",
		code: "plugin.profile_policy_context_required",
	});
});

test("a background job reads the policy of the profile it names", async () => {
	pluginProfilePoliciesService.defineRule("bedtime", { key: "maxMinutes", type: "number", default: 120, min: 0, max: 600 });
	await seedPolicyProfiles();

	const policy = await pluginProfilePoliciesService.getForProfile("parent");

	expect(policy.rules["plugin.bedtime.maxMinutes"]).toBe(120);
});

test("unregistering the rule removes it from the editor's rule list", () => {
	const { unregister } = pluginProfilePoliciesService.defineRule("bedtime", { key: "enabled", type: "boolean", default: false });

	unregister();

	expect(profilePolicyRuleRegistry.get("plugin.bedtime.enabled")).toBeUndefined();
});

test("a plugin rule keeps its display label for the editor, cut to 120 characters", () => {
	const { key } = pluginProfilePoliciesService.defineRule("bedtime", {
		key: "curfew",
		type: "boolean",
		default: false,
		label: "x".repeat(130),
		description: "Stops playback after the curfew.",
	});

	expect(profilePolicyRuleRegistry.get(key)?.label).toBe("x".repeat(120));
	expect(profilePolicyRuleRegistry.get(key)?.description).toBe("Stops playback after the curfew.");
});

test.each([
	[{ key: "../escape", type: "boolean" as const, default: false }, "profile_policy.rule_key_outside_namespace"],
	[{ key: "limit", type: "number" as const, default: "ten" }, "profile_policy.rule_invalid_default"],
	[{ key: "mode", type: "enum" as const, default: "strict" }, "profile_policy.rule_invalid_default"],
])("a malformed plugin rule %p is refused with %s", (input, code) => {
	expect(() => pluginProfilePoliciesService.defineRule("bedtime", input)).toThrow(
		expect.objectContaining({ category: "validation", code }),
	);
});
