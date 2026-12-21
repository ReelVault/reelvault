import { afterEach, expect, test } from "bun:test";

import { CORE_POLICY_FLAG_RULES, CORE_POLICY_RATING_RULES, CORE_POLICY_RULE_KEYS } from "@/config/profile-policy-rules.config";
import type { ProfilePolicyRow } from "@/repositories/users/profiles/profile-policies.repository";

import { policyRule, profilePolicyRuleRegistry } from "./profile-policy-rules.registry";
import { isPolicyAtLeastAsRestrictive, toResolvedPolicy, unrestrictedPolicy } from "./profile-policy.service";

afterEach(() => {
	profilePolicyRuleRegistry.unregisterSource("bedtime");
});

function row(rules: Record<string, unknown>): ProfilePolicyRow {
	return {
		id: "policy-1",
		name: "Strict",
		description: null,
		rules,
		createdAt: new Date("2026-01-01T00:00:00.000Z"),
		updatedAt: new Date("2026-01-01T00:00:00.000Z"),
	};
}

test("every core rule is projected into the resolved policy", () => {
	const projected = new Set<string>([...Object.values(CORE_POLICY_FLAG_RULES), ...CORE_POLICY_RATING_RULES]);

	expect(Object.values(CORE_POLICY_RULE_KEYS).filter((key) => !projected.has(key))).toEqual([]);
});

test("core policy rule keys keep the published vocabulary in definition order", () => {
	expect(Object.entries(CORE_POLICY_RULE_KEYS)).toEqual([
		["restrictRatings", "content.restrictRatings"],
		["allowedRatings", "content.allowedRatings"],
		["includeUnrated", "content.includeUnrated"],
		["blockPlayback", "playback.block"],
		["blockDownloads", "downloads.block"],
		["blockProfileCreation", "profiles.blockCreation"],
		["lockSwitching", "profiles.lockSwitching"],
	]);
});

test("a policy without stored values allows every rating and blocks nothing", () => {
	const policy = toResolvedPolicy(row({}));

	expect(policy.allowedRatings).toBeNull();
	expect(policy.includeUnrated).toBe(true);
	expect(policy.blockPlayback).toBe(false);
	expect(policy.blockDownloads).toBe(false);
	expect(policy.blockProfileCreation).toBe(false);
	expect(policy.lockSwitching).toBe(false);
});

test("each boolean flag reads its own rule", () => {
	const cases = [
		{ field: "blockPlayback", key: CORE_POLICY_RULE_KEYS.blockPlayback },
		{ field: "blockDownloads", key: CORE_POLICY_RULE_KEYS.blockDownloads },
		{ field: "blockProfileCreation", key: CORE_POLICY_RULE_KEYS.blockProfileCreation },
		{ field: "lockSwitching", key: CORE_POLICY_RULE_KEYS.lockSwitching },
	] as const;

	for (const { field, key } of cases) {
		const policy = toResolvedPolicy(row({ [key]: true }));
		const flags = {
			blockPlayback: policy.blockPlayback,
			blockDownloads: policy.blockDownloads,
			blockProfileCreation: policy.blockProfileCreation,
			lockSwitching: policy.lockSwitching,
		};

		expect(flags).toEqual({
			blockPlayback: field === "blockPlayback",
			blockDownloads: field === "blockDownloads",
			blockProfileCreation: field === "blockProfileCreation",
			lockSwitching: field === "lockSwitching",
		});
	}
});

test("stored core rules reach their matching resolved fields", () => {
	const policy = toResolvedPolicy(
		row({
			[CORE_POLICY_RULE_KEYS.restrictRatings]: true,
			[CORE_POLICY_RULE_KEYS.allowedRatings]: ["G", "PG"],
			[CORE_POLICY_RULE_KEYS.includeUnrated]: false,
			[CORE_POLICY_RULE_KEYS.blockPlayback]: true,
			[CORE_POLICY_RULE_KEYS.blockDownloads]: true,
			[CORE_POLICY_RULE_KEYS.blockProfileCreation]: true,
			[CORE_POLICY_RULE_KEYS.lockSwitching]: true,
		}),
	);

	expect(policy.allowedRatings).toEqual(new Set(["G", "PG"]));
	expect(policy.includeUnrated).toBe(false);
	expect(policy.blockPlayback).toBe(true);
	expect(policy.blockDownloads).toBe(true);
	expect(policy.blockProfileCreation).toBe(true);
	expect(policy.lockSwitching).toBe(true);
});

test("a policy whose plugin rule differs from the baseline is not at least as restrictive", () => {
	const baselineResolved = toResolvedPolicy(row({ [CORE_POLICY_RULE_KEYS.lockSwitching]: true }));
	const baseline = { ...baselineResolved, rules: { ...baselineResolved.rules, "plugin.example.strict": true } };
	const candidateResolved = toResolvedPolicy(row({ [CORE_POLICY_RULE_KEYS.lockSwitching]: true }));
	const candidate = { ...candidateResolved, rules: { ...candidateResolved.rules, "plugin.example.strict": false } };

	expect(isPolicyAtLeastAsRestrictive(candidate, baseline)).toBe(false);
});

test("a policy whose plugin rule matches the baseline and restricts a rating subset is at least as restrictive", () => {
	const baselineResolved = toResolvedPolicy(
		row({
			[CORE_POLICY_RULE_KEYS.lockSwitching]: true,
			[CORE_POLICY_RULE_KEYS.restrictRatings]: true,
			[CORE_POLICY_RULE_KEYS.allowedRatings]: ["G", "PG"],
			[CORE_POLICY_RULE_KEYS.includeUnrated]: false,
		}),
	);
	const baseline = { ...baselineResolved, rules: { ...baselineResolved.rules, "plugin.example.strict": true } };
	const candidateResolved = toResolvedPolicy(
		row({
			[CORE_POLICY_RULE_KEYS.lockSwitching]: true,
			[CORE_POLICY_RULE_KEYS.restrictRatings]: true,
			[CORE_POLICY_RULE_KEYS.allowedRatings]: ["G"],
			[CORE_POLICY_RULE_KEYS.includeUnrated]: false,
		}),
	);
	const candidate = { ...candidateResolved, rules: { ...candidateResolved.rules, "plugin.example.strict": true } };

	expect(isPolicyAtLeastAsRestrictive(candidate, baseline)).toBe(true);
});

test("two resolves of one policy row return the same restricted policy", () => {
	const restricted = row({
		[CORE_POLICY_RULE_KEYS.restrictRatings]: true,
		[CORE_POLICY_RULE_KEYS.allowedRatings]: ["G", "PG"],
		[CORE_POLICY_RULE_KEYS.includeUnrated]: false,
		[CORE_POLICY_RULE_KEYS.lockSwitching]: true,
	});
	const first = toResolvedPolicy(restricted);
	const second = toResolvedPolicy(restricted);

	expect(second).toBe(first);
	expect(second.allowedRatings).toEqual(new Set(["G", "PG"]));
	expect(second.includeUnrated).toBe(false);
	expect(second.lockSwitching).toBe(true);
});

test("a shared resolved policy is frozen with its rules and rating list", () => {
	const policy = toResolvedPolicy(
		row({
			[CORE_POLICY_RULE_KEYS.restrictRatings]: true,
			[CORE_POLICY_RULE_KEYS.allowedRatings]: ["G", "PG"],
		}),
	);

	expect(Object.isFrozen(policy)).toBe(true);
	expect(Object.isFrozen(policy.rules)).toBe(true);
	expect(Object.isFrozen(policy.rules[CORE_POLICY_RULE_KEYS.allowedRatings])).toBe(true);
});

test("a policy row replaced by a new snapshot object resolves its own rules", () => {
	const before = row({
		[CORE_POLICY_RULE_KEYS.restrictRatings]: true,
		[CORE_POLICY_RULE_KEYS.allowedRatings]: ["G", "PG"],
		[CORE_POLICY_RULE_KEYS.lockSwitching]: true,
	});
	const replaced = row({
		[CORE_POLICY_RULE_KEYS.restrictRatings]: true,
		[CORE_POLICY_RULE_KEYS.allowedRatings]: ["G"],
		[CORE_POLICY_RULE_KEYS.includeUnrated]: true,
		[CORE_POLICY_RULE_KEYS.lockSwitching]: false,
	});

	expect(toResolvedPolicy(before).lockSwitching).toBe(true);
	const policy = toResolvedPolicy(replaced);

	expect(policy.allowedRatings).toEqual(new Set(["G"]));
	expect(policy.includeUnrated).toBe(true);
	expect(policy.lockSwitching).toBe(false);
});

test("registering a plugin rule adds its stored value to an already resolved row", () => {
	const stored = row({ [CORE_POLICY_RULE_KEYS.lockSwitching]: true, "plugin.bedtime.maxMinutes": 45 });

	expect(Object.hasOwn(toResolvedPolicy(stored).rules, "plugin.bedtime.maxMinutes")).toBe(false);

	profilePolicyRuleRegistry.registerPluginRule("bedtime", policyRule.number("plugin.bedtime.maxMinutes", 0, 600, 120));
	const policy = toResolvedPolicy(stored);

	expect(policy.rules["plugin.bedtime.maxMinutes"]).toBe(45);
	expect(policy.lockSwitching).toBe(true);
});

test("the returned unregister removes a plugin rule from an already resolved row", () => {
	const unregister = profilePolicyRuleRegistry.registerPluginRule("bedtime", policyRule.number("plugin.bedtime.maxMinutes", 0, 600, 120));
	const stored = row({ [CORE_POLICY_RULE_KEYS.lockSwitching]: true, "plugin.bedtime.maxMinutes": 45 });

	expect(toResolvedPolicy(stored).rules["plugin.bedtime.maxMinutes"]).toBe(45);

	unregister();
	const policy = toResolvedPolicy(stored);

	expect(Object.hasOwn(policy.rules, "plugin.bedtime.maxMinutes")).toBe(false);
	expect(policy.lockSwitching).toBe(true);
});

test("unregistering a plugin source removes its rule from an already resolved row", () => {
	profilePolicyRuleRegistry.registerPluginRule("bedtime", policyRule.number("plugin.bedtime.maxMinutes", 0, 600, 120));
	const stored = row({ [CORE_POLICY_RULE_KEYS.blockPlayback]: true, "plugin.bedtime.maxMinutes": 45 });

	expect(toResolvedPolicy(stored).rules["plugin.bedtime.maxMinutes"]).toBe(45);

	profilePolicyRuleRegistry.unregisterSource("bedtime");
	const policy = toResolvedPolicy(stored);

	expect(Object.hasOwn(policy.rules, "plugin.bedtime.maxMinutes")).toBe(false);
	expect(policy.blockPlayback).toBe(true);
});

test("an unrestricted policy follows plugin rules registering and unregistering", () => {
	expect(Object.hasOwn(unrestrictedPolicy().rules, "plugin.bedtime.maxMinutes")).toBe(false);

	profilePolicyRuleRegistry.registerPluginRule("bedtime", policyRule.number("plugin.bedtime.maxMinutes", 0, 600, 120));

	expect(unrestrictedPolicy().rules["plugin.bedtime.maxMinutes"]).toBe(120);
	expect(unrestrictedPolicy().allowedRatings).toBeNull();

	profilePolicyRuleRegistry.unregisterSource("bedtime");

	expect(Object.hasOwn(unrestrictedPolicy().rules, "plugin.bedtime.maxMinutes")).toBe(false);
	expect(unrestrictedPolicy().blockPlayback).toBe(false);
});

test("an unrestricted policy is the same projection with no stored rules", () => {
	const policy = unrestrictedPolicy();

	expect(policy.allowedRatings).toBeNull();
	expect(policy.includeUnrated).toBe(true);
	expect(policy.blockPlayback).toBe(false);
	expect(policy.blockDownloads).toBe(false);
	expect(policy.blockProfileCreation).toBe(false);
	expect(policy.lockSwitching).toBe(false);
});
