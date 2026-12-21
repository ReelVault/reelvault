import type { ProfilePolicyTemplate } from "@reelvault/sdk/common";

import { CORE_POLICY_RULE_KEYS } from "./profile-policy-rules.config";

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
		rules: {
			[K.restrictRatings]: true,
			[K.allowedRatings]: TEEN_RATINGS,
			[K.includeUnrated]: false,
			[K.blockProfileCreation]: true,
			[K.lockSwitching]: true,
		},
	},
	{ id: "browse-only", name: "Browse only", rules: { [K.blockPlayback]: true, [K.blockDownloads]: true } },
	{ id: "no-downloads", name: "No downloads", rules: { [K.blockDownloads]: true } },
];

export const DEFAULT_SEEDED_TEMPLATE_IDS: readonly string[] = ["kids", "teens"];
