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

test("rule builders accept exactly the values their codec accepts", () => {
	const enabled = policyRule.boolean("plugin.bedtime.enabled", true);
	const minutes = policyRule.number("plugin.bedtime.maxMinutes", 0, 60, 30);
	const mode = policyRule.enum("plugin.bedtime.mode", ["calm", "strict"], "calm");

	expect(enabled.validate(true)).toBe(true);
	expect(enabled.validate(false)).toBe(false);
	expect(enabled.validate("true")).toBeNull();

	expect(minutes.validate(0)).toBe(0);
	expect(minutes.validate(60)).toBe(60);
	expect(minutes.validate(-1)).toBeNull();
	expect(minutes.validate(61)).toBeNull();
	expect(minutes.validate("30")).toBeNull();

	expect(mode.validate("strict")).toBe("strict");
	expect(mode.validate("other")).toBeNull();
	expect(mode.validate(1)).toBeNull();
});

test("values of a disabled plugin's rules stay stored until it returns", () => {
	const stored = { "plugin.bedtime.maxMinutes": 45 };

	const patched = profilePolicyRuleRegistry.applyPatch(stored, { "playback.block": true });

	expect(patched).toEqual({ "plugin.bedtime.maxMinutes": 45, "playback.block": true });
	expect(profilePolicyRuleRegistry.resolve(patched)["plugin.bedtime.maxMinutes"]).toBeUndefined();
});
