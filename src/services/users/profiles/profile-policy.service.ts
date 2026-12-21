import type { EffectiveProfilePolicy, ProfilePolicy, ProfilePolicyRuleValue } from "@reelvault/sdk/common";

import { CORE_POLICY_FLAG_RULES, CORE_POLICY_RULE_KEYS } from "@/config/profile-policy-rules.config";
import { profilePoliciesRepository, type ProfilePolicyRow } from "@/repositories/users/profiles/profile-policies.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { DomainError } from "@/utils/errors/domain.errors";

import { profilePolicyRuleRegistry, toStoredRules } from "./profile-policy-rules.registry";

/**
 * The rules core enforces for one profile, resolved from its policy row. The
 * rating list is a set so per-title checks stay O(1) on long lists.
 */
export interface ResolvedProfilePolicy {
	readonly id: string | null;
	readonly name: string | null;
	/** `null` allows every rating. */
	readonly allowedRatings: ReadonlySet<string> | null;
	readonly includeUnrated: boolean;
	readonly blockPlayback: boolean;
	readonly blockDownloads: boolean;
	readonly blockProfileCreation: boolean;
	readonly lockSwitching: boolean;
	/** Every defined rule, core and plugin, with its effective value. */
	readonly rules: Readonly<Record<string, ProfilePolicyRuleValue>>;
}

type CorePolicyFlag = keyof typeof CORE_POLICY_FLAG_RULES;

function isCorePolicyFlag(name: string): name is CorePolicyFlag {
	return Object.hasOwn(CORE_POLICY_FLAG_RULES, name);
}

const CORE_POLICY_FLAG_NAMES = Object.keys(CORE_POLICY_FLAG_RULES).filter((name) => isCorePolicyFlag(name));

/** Every boolean flag is read from its declared rule; the field names are not repeated in `fromRules`. */
function projectFlags(rules: Readonly<Record<string, ProfilePolicyRuleValue>>): Record<CorePolicyFlag, boolean> {
	const flags: Record<string, boolean> = {};
	for (const name of CORE_POLICY_FLAG_NAMES) flags[name] = rules[CORE_POLICY_FLAG_RULES[name]] === true;

	if (hasEveryCorePolicyFlag(flags)) return flags;

	throw new DomainError("internal", "Core policy flag projection is incomplete", { code: "profile_policy.flags_incomplete" });
}

function hasEveryCorePolicyFlag(flags: Record<string, boolean>): flags is Record<CorePolicyFlag, boolean> {
	return CORE_POLICY_FLAG_NAMES.every((name) => typeof flags[name] === "boolean");
}

function freezeRuleValues(rules: Readonly<Record<string, ProfilePolicyRuleValue>>): Readonly<Record<string, ProfilePolicyRuleValue>> {
	const frozen: Record<string, ProfilePolicyRuleValue> = { ...rules };
	for (const [key, value] of Object.entries(frozen)) {
		if (Array.isArray(value)) {
			const copy = [...value];
			Object.freeze(copy);
			frozen[key] = copy;
		}
	}

	return Object.freeze(frozen);
}

function fromRules(id: string | null, name: string | null, rules: Readonly<Record<string, ProfilePolicyRuleValue>>): ResolvedProfilePolicy {
	const ratings = rules[CORE_POLICY_RULE_KEYS.allowedRatings];
	const frozenRules = freezeRuleValues(rules);

	return Object.freeze({
		id,
		name,
		allowedRatings: rules[CORE_POLICY_RULE_KEYS.restrictRatings] === true ? new Set(Array.isArray(ratings) ? ratings : []) : null,
		includeUnrated: rules[CORE_POLICY_RULE_KEYS.includeUnrated] !== false,
		...projectFlags(rules),
		rules: frozenRules,
	});
}

interface CachedResolvedPolicy {
	readonly generation: number;
	readonly policy: ResolvedProfilePolicy;
}

/**
 * Resolved policies memoized by policy-row identity and registry generation.
 * The policies repository replaces its row objects on every snapshot reload,
 * so a replaced row misses here and recomputes; a plugin rule registering or
 * unregistering bumps the generation and busts every entry. The WeakMap drops
 * entries with their rows, and shared policies are frozen by `fromRules`.
 */
const resolvedByRow = new WeakMap<ProfilePolicyRow, CachedResolvedPolicy>();
let unrestrictedCached: CachedResolvedPolicy | undefined;

export function unrestrictedPolicy(): ResolvedProfilePolicy {
	const generation = profilePolicyRuleRegistry.generation();
	if (unrestrictedCached?.generation === generation) return unrestrictedCached.policy;

	const policy = fromRules(null, null, profilePolicyRuleRegistry.resolve(null));
	unrestrictedCached = { generation, policy };

	return policy;
}

export function toResolvedPolicy(row: ProfilePolicyRow | undefined): ResolvedProfilePolicy {
	if (!row) return unrestrictedPolicy();

	const generation = profilePolicyRuleRegistry.generation();
	const cached = resolvedByRow.get(row);
	if (cached?.generation === generation) return cached.policy;

	const policy = fromRules(row.id, row.name, profilePolicyRuleRegistry.resolve(row.rules));
	resolvedByRow.set(row, { generation, policy });

	return policy;
}

/** The policy of a profile id that is already known to exist, or none. */
export async function resolvePolicyById(policyId: string | null | undefined): Promise<ResolvedProfilePolicy> {
	if (!policyId) return unrestrictedPolicy();

	return toResolvedPolicy(await profilePoliciesRepository.findById(policyId));
}

/**
 * Reads the profile through the auth cache and the policy through the policy
 * snapshot, so the many per-request callers cost no extra database round trip.
 * A missing profile or policy is unrestricted: deleting a policy releases its
 * profiles on purpose.
 */
export async function resolveProfilePolicy(profileId: string | undefined): Promise<ResolvedProfilePolicy> {
	if (!profileId) return unrestrictedPolicy();
	const profile = await profilesRepository.findByPrimaryIdCached(profileId);

	return await resolvePolicyById(profile?.policyId);
}

/**
 * Whether the profile's policy locks switching. Such a profile keeps no admin powers on an admin account, the same rule
 * `requireUnlockedAdminProfile` enforces on the admin routes.
 */
export async function isAdminProfileRestricted(profileId: string | undefined): Promise<boolean> {
	return (await resolveProfilePolicy(profileId)).lockSwitching;
}

/** Refuses an id that names no policy, so a typo never leaves a profile silently unrestricted. */
export async function assertPolicyExists(policyId: string | null | undefined): Promise<void> {
	if (!policyId) return;
	if (!(await profilePoliciesRepository.findById(policyId)))
		throw new DomainError("validation", "Unknown profile policy", { code: "profile.policy_unknown", params: { policyId } });
}

/** True when the policy hides no title at all. */
export function allowsAllContent(policy: ResolvedProfilePolicy): boolean {
	return policy.allowedRatings === null;
}

/** Core rule keys decided by the projected fields below, not the generic rule pass. */
const CORE_RULE_KEYS: ReadonlySet<string> = new Set(Object.values(CORE_POLICY_RULE_KEYS));

function ruleValuesEqual(left: ProfilePolicyRuleValue | undefined, right: ProfilePolicyRuleValue | undefined): boolean {
	if (Array.isArray(left) && Array.isArray(right)) return left.length === right.length && left.every((item) => right.includes(item));

	return left === right;
}

/**
 * Whether `candidate` restricts at least everything `baseline` does. The core
 * boolean flags read `true` as restrictive; ratings compare as sets, with the
 * unrated decision binding only when both policies restrict ratings. Every
 * other rule must match exactly, because core cannot rank a plugin rule's
 * values — a differing plugin rule is never treated as "more restrictive".
 */
export function isPolicyAtLeastAsRestrictive(candidate: ResolvedProfilePolicy, baseline: ResolvedProfilePolicy): boolean {
	if (baseline.allowedRatings !== null) {
		const baselineRatings = baseline.allowedRatings;
		if (candidate.allowedRatings === null) return false;
		if (![...candidate.allowedRatings].every((rating) => baselineRatings.has(rating))) return false;
		if (!baseline.includeUnrated && candidate.includeUnrated) return false;
	}

	for (const flag of CORE_POLICY_FLAG_NAMES) {
		if (baseline[flag] && !candidate[flag]) return false;
	}

	const keys = new Set([...Object.keys(baseline.rules), ...Object.keys(candidate.rules)]);
	for (const key of keys) {
		if (CORE_RULE_KEYS.has(key)) continue;
		if (!ruleValuesEqual(candidate.rules[key], baseline.rules[key])) return false;
	}

	return true;
}

export function toEffectiveProfilePolicy(policy: ResolvedProfilePolicy): EffectiveProfilePolicy {
	return { id: policy.id, name: policy.name, rules: { ...policy.rules } };
}

/** The wire shape of one policy, shared by the member list and the admin list. */
export function toProfilePolicy(row: ProfilePolicyRow, profileCount: number): ProfilePolicy {
	return {
		id: row.id,
		name: row.name,
		description: row.description,
		rules: toStoredRules(row.rules),
		profileCount,
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
	};
}

/** Every policy a profile can be assigned, with the number of profiles using it, in name order. */
export async function listProfilePolicies(): Promise<ProfilePolicy[]> {
	const [rows, counts] = await Promise.all([profilePoliciesRepository.list(), profilePoliciesRepository.countProfilesByPolicy()]);

	return rows.map((row) => toProfilePolicy(row, counts.get(row.id) ?? 0));
}
