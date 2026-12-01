import { afterEach, expect, test } from "bun:test";
import { profilePolicyRuleRegistry } from "@/services/users/profile-policy-rules.registry";
import { insertProfilePolicies, insertProfiles, insertUsers } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { pluginProfilePoliciesService } from "./plugin.profile-policies";

const db = useTestDatabase();

afterEach(() => {
	profilePolicyRuleRegistry.unregisterSource("bedtime");
});

test("a plugin rule is stored under the plugin namespace and read back for a profile", async () => {
	const { key } = pluginProfilePoliciesService.defineRule("bedtime", { key: "maxMinutes", type: "number", default: 120, min: 0, max: 600 });
	await insertUsers(db.client(), { id: "user-1", name: "Parent", email: "parent@example.com", emailVerified: true });
	await insertProfilePolicies(db.client(), { id: "policy-kids", name: "Kids", rules: { "plugin.bedtime.maxMinutes": 45 } });
	await insertProfiles(db.client(), [
		{ id: "kid", userId: "user-1", name: "Kid", policyId: "policy-kids" },
		{ id: "parent", userId: "user-1", name: "Parent" },
	]);

	expect(key).toBe("plugin.bedtime.maxMinutes");
	expect((await pluginProfilePoliciesService.getForProfile("kid")).rules[key]).toBe(45);
	expect((await pluginProfilePoliciesService.getForProfile("parent")).rules[key]).toBe(120);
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
