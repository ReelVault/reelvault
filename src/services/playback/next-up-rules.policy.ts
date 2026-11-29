import type { NextUpRules } from "@/config/playback-rules.config";

const DAY_MS = 24 * 60 * 60 * 1000;

export function isNextUpRejected(rules: NextUpRules, metadataId: string): boolean {
	return rules.rejectedSeriesIds.includes(metadataId);
}

export function isRewatching(rules: NextUpRules, metadataId: string): boolean {
	return rules.rewatchSeriesIds.includes(metadataId);
}

interface NextUpProgressInput<P> {
	rules: NextUpRules;
	metadataId: string;
	now: Date;
	progressRows: readonly P[];
	/** Whether every playable episode was completed at some point, even before the age cap. */
	allEpisodesWatched: boolean;
}

/**
 * Saved progress older than the cap cannot drive a Next Up suggestion. A completed
 * series marked for rewatch keeps its newest row so the following episode can be
 * offered even when that row is older than the cap.
 */
export function selectNextUpProgress<P extends { updatedAt?: Date | undefined }>(input: NextUpProgressInput<P>): P[] {
	const { rules, metadataId, now, progressRows, allEpisodesWatched } = input;
	if (rules.maxAgeDays === null) return [...progressRows];

	const cutoff = now.getTime() - rules.maxAgeDays * DAY_MS;
	const recent = progressRows.filter((row) => !row.updatedAt || row.updatedAt.getTime() >= cutoff);
	if (recent.length > 0 || !allEpisodesWatched || !isRewatching(rules, metadataId)) return recent;

	let newest: P | undefined;
	for (const row of progressRows) {
		if (!newest || (row.updatedAt?.getTime() ?? 0) > (newest.updatedAt?.getTime() ?? 0)) newest = row;
	}

	return newest ? [newest] : [];
}
