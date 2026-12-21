import { MAX_NEXT_UP_AGE_DAYS } from "@reelvault/sdk/common";

/** The shared Next Up age bound lives in the SDK so clients and server enforce the same limit. */
export { MAX_NEXT_UP_AGE_DAYS };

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

/** A profile can shift subtitle timing by at most ten seconds in either direction. */
export const MAX_SUBTITLE_DELAY_MS = 10_000;

export function isSubtitleDelayMs(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && Math.abs(value) <= MAX_SUBTITLE_DELAY_MS;
}

/** How a profile orders one series' episodes. `dvd` uses the stored season/episode numbers (no separate DVD column exists). */
export const EPISODE_ORDER_MODES = ["airing", "dvd", "absolute", "manual"] as const;
export type EpisodeOrderMode = (typeof EPISODE_ORDER_MODES)[number];
export const DEFAULT_EPISODE_ORDER_MODE: EpisodeOrderMode = "airing";

export interface EpisodeOrdering {
	mode: EpisodeOrderMode;
	/** Explicit order for `manual`; empty for the other modes. */
	episodeIds: string[];
}

export const DEFAULT_EPISODE_ORDERING: EpisodeOrdering = { mode: DEFAULT_EPISODE_ORDER_MODE, episodeIds: [] };

/** Stored values are untrusted JSON; unknown modes fall back to the default. */
export function isEpisodeOrderMode(value: unknown): value is EpisodeOrderMode {
	return typeof value === "string" && (EPISODE_ORDER_MODES as readonly string[]).includes(value);
}

/** Keeps a clean id list only for manual mode; ids not in the series are ignored when the order is applied. */
export function normalizeEpisodeOrdering(raw: Readonly<Record<string, unknown>> | EpisodeOrdering): EpisodeOrdering {
	const mode = isEpisodeOrderMode(raw.mode) ? raw.mode : DEFAULT_EPISODE_ORDER_MODE;
	if (mode !== "manual") return { mode, episodeIds: [] };

	const seen = new Set<string>();
	const episodeIds: string[] = [];
	for (const id of stringIds(raw.episodeIds)) {
		if (seen.has(id)) continue;
		seen.add(id);
		episodeIds.push(id);
	}

	return { mode, episodeIds };
}

/** A title without a stored preference keeps its existing numbering-mode behavior. */
export function defaultOrderingFor(numberingMode?: string | null): EpisodeOrdering {
	return numberingMode === "absolute" ? { mode: "absolute", episodeIds: [] } : DEFAULT_EPISODE_ORDERING;
}
