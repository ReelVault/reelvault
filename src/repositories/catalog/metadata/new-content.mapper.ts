export type NewContentBadge = "title" | "episodes";

/**
 * A newly added title and its first media can be stamped seconds apart by the
 * scanner. Within this tolerance they count as one event and the title is
 * marked `"title"` instead of looking like an update to an existing title.
 */
export const NEW_CONTENT_CREATED_AT_TOLERANCE_MS = 60_000;

const MS_PER_DAY = 86_400_000;

/** Fields added to the SDK metadata DTO until the shared contract ships them. */
export interface MetadataNewContentFields {
	/** ISO timestamp of the newest media file, or null when the title has no media. */
	latestMediaCreatedAt: string | null;
	/** Null when no badge applies; optional in the SDK contract for older clients. */
	newContent: NewContentBadge | null;
}

/** The two column values the badge needs, read from the already-fetched row. */
export interface NewContentSource {
	type: string;
	createdAt: Date;
	latestMediaCreatedAt: Date | null;
}

/**
 * `"title"` when the title itself is new (always for movies), `"episodes"` when
 * media was added to an existing series (a new season or episode), null when
 * the title has no media, the window is disabled (`0`) or the newest media is
 * older than the configured window.
 *
 * "Existed before" means `latestMediaCreatedAt` is more than
 * NEW_CONTENT_CREATED_AT_TOLERANCE_MS after `createdAt`; a first scan where
 * both timestamps are close is deliberately reported as `"title"`.
 */
export function newContentBadge(source: NewContentSource, windowDays: number, nowMs: number): NewContentBadge | null {
	if (windowDays <= 0 || !source.latestMediaCreatedAt) return null;

	const latestMediaMs = source.latestMediaCreatedAt.getTime();
	if (latestMediaMs > nowMs || nowMs - latestMediaMs >= windowDays * MS_PER_DAY) return null;

	if (source.type !== "tv_show") return "title";

	return latestMediaMs - source.createdAt.getTime() > NEW_CONTENT_CREATED_AT_TOLERANCE_MS ? "episodes" : "title";
}

/** Decorates one projected row from its source columns without another query. */
export function withNewContentFields<TRow extends object>(
	row: TRow,
	source: NewContentSource,
	windowDays: number,
	nowMs: number = Date.now(),
): TRow & MetadataNewContentFields {
	return {
		...row,
		latestMediaCreatedAt: source.latestMediaCreatedAt?.toISOString() ?? null,
		newContent: newContentBadge(source, windowDays, nowMs),
	};
}
