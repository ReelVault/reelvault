import { CORE_POLICY_RULE_KEYS } from "@reelvault/sdk/common";

/**
 * Rule keys core reads. The vocabulary lives in the SDK (`@reelvault/sdk/common`)
 * so clients branch on the same names; this module keeps the server-side
 * projections over it. A plugin never uses these names.
 */
export { CORE_POLICY_RULE_KEYS };

/**
 * Boolean core rules with a top-level `ResolvedProfilePolicy` flag, keyed by
 * the flag name. The projection derives every flag from this map, so a new
 * boolean rule is exposed by adding it here instead of editing `fromRules`.
 */
export const CORE_POLICY_FLAG_RULES = {
	blockPlayback: CORE_POLICY_RULE_KEYS.blockPlayback,
	blockDownloads: CORE_POLICY_RULE_KEYS.blockDownloads,
	blockProfileCreation: CORE_POLICY_RULE_KEYS.blockProfileCreation,
	lockSwitching: CORE_POLICY_RULE_KEYS.lockSwitching,
} as const;

/** Core rules that form the rating projection rather than a standalone flag. */
export const CORE_POLICY_RATING_RULES = [
	CORE_POLICY_RULE_KEYS.restrictRatings,
	CORE_POLICY_RULE_KEYS.allowedRatings,
	CORE_POLICY_RULE_KEYS.includeUnrated,
] as const;
