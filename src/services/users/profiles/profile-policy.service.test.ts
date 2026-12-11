import { expect, test } from "bun:test";
import { CORE_POLICY_FLAG_RULES, CORE_POLICY_RATING_RULES, CORE_POLICY_RULE_KEYS } from "@/config/profile-policy-rules.config";
import type { ProfilePolicyRow } from "@/repositories/users/profiles/profile-policies.repository";
import { isPolicyAtLeastAsRestrictive, toResolvedPolicy, unrestrictedPolicy } from "./profile-policy.service";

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

test("an unrestricted policy is the same projection with no stored rules", () => {
	const policy = unrestrictedPolicy();

	expect(policy.allowedRatings).toBeNull();
	expect(policy.includeUnrated).toBe(true);
	expect(policy.blockPlayback).toBe(false);
	expect(policy.blockDownloads).toBe(false);
	expect(policy.blockProfileCreation).toBe(false);
	expect(policy.lockSwitching).toBe(false);
});
