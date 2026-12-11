import { type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { DAY } from "@/config/server/server.constants";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { buildContentRatingPolicyFilter, type ContentRatingPolicyFilter } from "@/repositories/catalog/metadata/metadata-filters.utils";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { formatDateOnly } from "@/utils/time/time.utils";
import {
	buildDiscoverEpisodeBranch,
	buildDiscoverMovieBranch,
	type DiscoverCardRow,
	mediaFileExists,
	readCandidatePage,
	toDiscoverCard,
} from "./discover-card.reader";

export interface UpcomingQuery {
	/** Inclusive UTC day, `YYYY-MM-DD`. */
	from: string;
	/** Inclusive UTC day, `YYYY-MM-DD`. */
	to: string;
	libraryId?: string | undefined;
	type?: "movie" | "episode" | "any" | undefined;
	page: number;
	limit: number;
	/** Server-derived rating ceiling applied to both branches; not a client parameter. */
	contentRatingPolicy?: ContentRatingPolicyFilter | undefined;
}

/**
 * Bounds are normalized `YYYY-MM-DD` days. A half-open range on the raw column
 * keeps the same day-inclusive semantics while letting SQLite bound the scan
 * with the `release_date` / `air_date` indexes, which `substr(date, 1, 10)` could not.
 */
function dateInRange(date: SQLiteColumn, query: UpcomingQuery): SQL {
	const exclusiveTo = formatDateOnly(new Date(Date.parse(`${query.to}T00:00:00.000Z`) + DAY), "utc");

	return sql`${date} >= ${query.from} and ${date} < ${exclusiveTo}`;
}

function movieBranch(query: UpcomingQuery): SQL {
	const inLibrary = mediaFileExists(sql`${schema.mediaFiles.metadataId} = ${schema.metadata.id}`, query.libraryId);
	const available = mediaFileExists(sql`${schema.mediaFiles.movieId} = ${schema.movies.id}`, query.libraryId);
	const allowed = query.contentRatingPolicy ? sql`and ${buildContentRatingPolicyFilter(query.contentRatingPolicy)}` : sql``;

	return buildDiscoverMovieBranch({
		where: sql`and ${dateInRange(schema.metadata.releaseDate, query)} and ${inLibrary} ${allowed}`,
		available: sql`case when ${available} then 1 else 0 end`,
		airDate: sql`substr(${schema.metadata.releaseDate}, 1, 10)`,
	});
}

function episodeBranch(query: UpcomingQuery): SQL {
	// The series must be in a library even when this particular episode has no file yet.
	const seriesInLibrary = mediaFileExists(sql`${schema.mediaFiles.metadataId} = ${schema.metadata.id}`, query.libraryId);
	const available = mediaFileExists(sql`${schema.mediaFiles.episodeId} = ${schema.episodes.id}`, query.libraryId);
	const allowed = query.contentRatingPolicy ? sql`and ${buildContentRatingPolicyFilter(query.contentRatingPolicy)}` : sql``;

	return buildDiscoverEpisodeBranch({
		where: sql`and ${schema.episodes.airDate} is not null and ${dateInRange(schema.episodes.airDate, query)} and ${seriesInLibrary} ${allowed}`,
		available: sql`case when ${available} then 1 else 0 end`,
		airDate: sql`substr(${schema.episodes.airDate}, 1, 10)`,
	});
}

/**
 * The calendar unions two differently keyed sources and needs one SQL-side sort,
 * LIMIT and window total across both, so the branches are assembled in one query.
 */
export function findUpcoming(query: UpcomingQuery, signal?: AbortSignal): { items: DiscoverCardRow[]; total: number } {
	throwIfAborted(signal);

	const branches: SQL[] = [];
	if (query.type === undefined || query.type === "any" || query.type === "movie") branches.push(movieBranch(query));
	if (query.type === undefined || query.type === "any" || query.type === "episode") branches.push(episodeBranch(query));
	if (branches.length === 0) return { items: [], total: 0 };

	const { rows, total } = readCandidatePage({
		branches,
		order: sql`c.airDate asc, c.id asc`,
		limit: query.limit,
		offset: (query.page - 1) * query.limit,
		withTotal: true,
	});

	throwIfAborted(signal);

	return { items: rows.map((row) => toDiscoverCard(row)), total };
}
