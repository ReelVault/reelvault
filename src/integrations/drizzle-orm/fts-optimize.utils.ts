/**
 * FTS5 records one row per term per segment in its `<index>_idx` shadow table,
 * so `count(DISTINCT segid)` is the exact segment count. `optimize` merges all
 * segments into one; running it again on a single-segment index is a no-op
 * write under the SQLite lock.
 */
export const FTS_OPTIMIZE_INDEXES = ["metadata_fts", "people_fts", "metadata_title_trigram"] as const;

/** A single segment is already merged; optimize only when at least three exist. */
export const FTS_OPTIMIZE_MIN_SEGMENTS = 3;

export function needsFtsOptimize(segmentCounts: Readonly<Record<string, number>>): boolean {
	return FTS_OPTIMIZE_INDEXES.some((name) => (segmentCounts[name] ?? 0) >= FTS_OPTIMIZE_MIN_SEGMENTS);
}
