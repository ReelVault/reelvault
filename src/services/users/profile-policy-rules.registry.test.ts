import { afterEach, expect, test } from "bun:test";
import { policyRule, profilePolicyRuleRegistry } from "./profile-policy-rules.registry";

afterEach(() => {
	profilePolicyRuleRegistry.unregisterSource("bedtime");
});

test("a plugin rule appears with its default and a stored value overrides it", () => {
	profilePolicyRuleRegistry.registerPluginRule("bedtime", policyRule.number("plugin.bedtime.maxMinutes", 0, 600, 120, { unit: "min" }));

	expect(profilePolicyRuleRegistry.resolve({})["plugin.bedtime.maxMinutes"]).toBe(120);
	expect(profilePolicyRuleRegistry.resolve({ "plugin.bedtime.maxMinutes": 45 })["plugin.bedtime.maxMinutes"]).toBe(45);
});

test("a plugin cannot define a rule outside its own namespace", () => {
	expect(() => profilePolicyRuleRegistry.registerPluginRule("bedtime", policyRule.boolean("playback.block", true))).toThrow(
		expect.objectContaining({ category: "validation", code: "profile_policy.rule_key_outside_namespace" }),
	);
});

test("an out-of-range plugin value is refused and a stored invalid value falls back to the default", () => {
	profilePolicyRuleRegistry.registerPluginRule("bedtime", policyRule.number("plugin.bedtime.maxMinutes", 0, 600, 120));

	expect(() => profilePolicyRuleRegistry.applyPatch({}, { "plugin.bedtime.maxMinutes": 900 })).toThrow(
		expect.objectContaining({ category: "validation", code: "profile_policy.rule_invalid" }),
	);
	expect(profilePolicyRuleRegistry.resolve({ "plugin.bedtime.maxMinutes": "soon" })["plugin.bedtime.maxMinutes"]).toBe(120);
});

test("values of a disabled plugin's rules stay stored until it returns", () => {
	const stored = { "plugin.bedtime.maxMinutes": 45 };

	const patched = profilePolicyRuleRegistry.applyPatch(stored, { "playback.block": true });

	expect(patched).toEqual({ "plugin.bedtime.maxMinutes": 45, "playback.block": true });
	expect(profilePolicyRuleRegistry.resolve(patched)["plugin.bedtime.maxMinutes"]).toBeUndefined();
});
