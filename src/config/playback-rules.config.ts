/** How a profile shows a series' specials: apart from the numbered seasons, in season 0, or not at all. */
export const SPECIALS_POLICIES = ["separate", "seasonZero", "hidden"] as const;
export type SpecialsPolicy = (typeof SPECIALS_POLICIES)[number];
export const DEFAULT_SPECIALS_POLICY: SpecialsPolicy = "separate";

/** Stored values are untrusted JSON; unknown policies fall back to the default. */
export function isSpecialsPolicy(value: unknown): value is SpecialsPolicy {
	return typeof value === "string" && (SPECIALS_POLICIES as readonly string[]).includes(value);
}

/** Profile-scoped Next Up rules: series to skip, an age cap on saved progress, and series being rewatched. */
export interface NextUpRules {
	rejectedSeriesIds: string[];
	maxAgeDays: number | null;
	rewatchSeriesIds: string[];
}

export const MAX_NEXT_UP_AGE_DAYS = 3650;
export const DEFAULT_NEXT_UP_RULES: NextUpRules = { rejectedSeriesIds: [], maxAgeDays: null, rewatchSeriesIds: [] };

function stringIds(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
}

/** Ignores malformed stored values field by field so one bad key cannot wipe the other rules. */
export function normalizeNextUpRules(raw: Readonly<Record<string, unknown>> | NextUpRules): NextUpRules {
	const days = raw.maxAgeDays;
	return {
		rejectedSeriesIds: stringIds(raw.rejectedSeriesIds),
		maxAgeDays: typeof days === "number" && Number.isInteger(days) && days >= 0 && days <= MAX_NEXT_UP_AGE_DAYS ? days : null,
		rewatchSeriesIds: stringIds(raw.rewatchSeriesIds),
	};
}
