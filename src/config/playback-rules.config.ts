/** How a profile shows a series' specials: apart from the numbered seasons, in season 0, or not at all. */
export const SPECIALS_POLICIES = ["separate", "seasonZero", "hidden"] as const;
export type SpecialsPolicy = (typeof SPECIALS_POLICIES)[number];
export const DEFAULT_SPECIALS_POLICY: SpecialsPolicy = "separate";

/** Stored values are untrusted JSON; unknown policies fall back to the default. */
export function isSpecialsPolicy(value: unknown): value is SpecialsPolicy {
	return typeof value === "string" && (SPECIALS_POLICIES as readonly string[]).includes(value);
}
