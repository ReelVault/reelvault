import type { EffectiveProfilePolicy, ProfilePolicyRuleValue, ProfilePolicyTemplate } from "@reelvault/sdk/common";
import { type ProfilePolicyRow, profilePoliciesRepository } from "@/repositories/profile-policies.repository";
import { profilesRepository } from "@/repositories/profiles.repository";
import { DomainError } from "@/utils/domain.errors";
import { CORE_POLICY_RULE_KEYS, profilePolicyRuleRegistry } from "./profile-policy-rules.registry";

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

function fromRules(id: string | null, name: string | null, rules: Readonly<Record<string, ProfilePolicyRuleValue>>): ResolvedProfilePolicy {
	const flag = (key: string) => rules[key] === true;
	const ratings = rules[CORE_POLICY_RULE_KEYS.allowedRatings];

	return {
		id,
		name,
		allowedRatings: flag(CORE_POLICY_RULE_KEYS.restrictRatings) ? new Set(Array.isArray(ratings) ? ratings : []) : null,
		includeUnrated: rules[CORE_POLICY_RULE_KEYS.includeUnrated] !== false,
		blockPlayback: flag(CORE_POLICY_RULE_KEYS.blockPlayback),
		blockDownloads: flag(CORE_POLICY_RULE_KEYS.blockDownloads),
		blockProfileCreation: flag(CORE_POLICY_RULE_KEYS.blockProfileCreation),
		lockSwitching: flag(CORE_POLICY_RULE_KEYS.lockSwitching),
		rules,
	};
}

/** Resolved per call: plugin rules come and go with their plugins, so defaults are never cached. */
export function unrestrictedPolicy(): ResolvedProfilePolicy {
	return fromRules(null, null, profilePolicyRuleRegistry.resolve(null));
}

export function toResolvedPolicy(row: ProfilePolicyRow | undefined): ResolvedProfilePolicy {
	if (!row) return unrestrictedPolicy();

	return fromRules(row.id, row.name, profilePolicyRuleRegistry.resolve(row.rules));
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

export function toEffectiveProfilePolicy(policy: ResolvedProfilePolicy): EffectiveProfilePolicy {
	return { id: policy.id, name: policy.name, rules: { ...policy.rules } };
}

/**
 * Rating scales the server can order, youngest audience first. They only help
 * an editor build an allow-list ("up to PG-13"); enforcement is the list itself,
 * so a rating system missing here still works when its values are listed.
 */
export const RATING_SCALES: ReadonlyArray<{ id: string; values: readonly string[] }> = [
	{ id: "us-mpa", values: ["G", "PG", "PG-13", "R", "NC-17"] },
	{ id: "us-tv", values: ["TV-Y", "TV-Y7", "TV-G", "TV-PG", "TV-14", "TV-MA"] },
];

const KIDS_RATINGS = ["G", "PG", "TV-Y", "TV-Y7", "TV-G", "TV-PG"];
const TEEN_RATINGS = [...KIDS_RATINGS, "PG-13", "TV-14"];

const K = CORE_POLICY_RULE_KEYS;

/** Starting points offered when an administrator creates a policy; `DEFAULT_SEEDED_TEMPLATE_IDS` are also the first-start seed. */
export const PROFILE_POLICY_TEMPLATES: readonly ProfilePolicyTemplate[] = [
	{
		id: "kids",
		name: "Kids",
		rules: {
			[K.restrictRatings]: true,
			[K.allowedRatings]: KIDS_RATINGS,
			[K.includeUnrated]: false,
			[K.blockProfileCreation]: true,
			[K.lockSwitching]: true,
		},
	},
	{
		id: "teens",
		name: "Teens",
		rules: { [K.restrictRatings]: true, [K.allowedRatings]: TEEN_RATINGS, [K.includeUnrated]: false, [K.blockProfileCreation]: true },
	},
	{ id: "browse-only", name: "Browse only", rules: { [K.blockPlayback]: true, [K.blockDownloads]: true } },
	{ id: "no-downloads", name: "No downloads", rules: { [K.blockDownloads]: true } },
];

export const DEFAULT_SEEDED_TEMPLATE_IDS: readonly string[] = ["kids", "teens"];
