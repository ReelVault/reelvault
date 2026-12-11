import { and, count, desc, eq, gte, inArray, lte, max, min, ne, notExists, or, type SQL, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/sqlite-core";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { type CreatedAtCursor, keysetWhere } from "@/integrations/drizzle-orm/query/keyset/keyset-cursor.utils";
import { metadataOn } from "@/integrations/drizzle-orm/utils/join-conditions.utils";
import { buildContentRatingPolicyFilter, type ContentRatingPolicyFilter } from "@/repositories/catalog/metadata/metadata-filters.utils";
import { throwIfAborted } from "@/utils/async/cancellation.utils";

/** A row of the merged watch-history export. `season`/`episode` are null for movies. */
export interface HistoryExportRow {
	title: string;
	type: "movie" | "tv_show";
	year: string | null;
	season: number | null;
	episode: number | null;
	watchedAt: string;
	position: number | null;
	duration: number | null;
	completed: boolean;
	source: "history" | "event";
}

/** Rows fetched per query. The export generator yields them one at a time. */
const EXPORT_PAGE_SIZE = 100;
/** A completion writes its history row and its event in one transaction; allow a one-second clock edge. */
const COMPLETION_MATCH_WINDOW_SECONDS = 2;

export interface HistoryExportReaderOptions {
	profileId: string;
	from?: Date | undefined;
	to?: Date | undefined;
	signal?: AbortSignal | undefined;
	/** Server-derived ceiling; a title the profile may not see stays out of its export. */
	contentRatingPolicy?: ContentRatingPolicyFilter | undefined;
}

function historyArm(options: HistoryExportReaderOptions, metadataId?: string) {
	const conditions: Array<SQL | undefined> = [eq(schema.watchedHistory.profileId, options.profileId)];
	if (options.from) conditions.push(gte(schema.watchedHistory.watchedAt, options.from));
	if (options.to) conditions.push(lte(schema.watchedHistory.watchedAt, options.to));
	if (metadataId) conditions.push(eq(schema.mediaFiles.metadataId, metadataId));
	if (options.contentRatingPolicy) conditions.push(buildContentRatingPolicyFilter(options.contentRatingPolicy));

	return databaseFactory
		.getClient()
		.select({
			id: schema.watchedHistory.id,
			source: sql<HistoryExportRow["source"]>`'history'`.as("source"),
			watchedAt: schema.watchedHistory.watchedAt,
			title: schema.metadata.title,
			type: schema.metadata.type,
			releaseDate: schema.metadata.releaseDate,
			season: schema.seasons.seasonNumber,
			episode: schema.episodes.episodeNumber,
			position: schema.watchedHistory.durationWatched,
			duration: schema.mediaFiles.duration,
			completed: schema.watchedHistory.isFullWatch,
		})
		.from(schema.watchedHistory)
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, schema.watchedHistory.mediaFileId))
		.innerJoin(schema.metadata, metadataOn(schema.mediaFiles.metadataId))
		.leftJoin(schema.episodes, eq(schema.episodes.id, schema.mediaFiles.episodeId))
		.leftJoin(schema.seasons, eq(schema.seasons.id, schema.episodes.seasonId))
		.where(and(...conditions));
}

function eventArm(options: HistoryExportReaderOptions, metadataId?: string) {
	const conditions: Array<SQL | undefined> = [
		eq(schema.playbackEvents.profileId, options.profileId),
		inArray(schema.playbackEvents.eventKind, ["stop", "complete"]),
	];
	if (options.from) conditions.push(gte(schema.playbackEvents.createdAt, options.from));
	if (options.to) conditions.push(lte(schema.playbackEvents.createdAt, options.to));
	if (metadataId) conditions.push(eq(schema.playbackEvents.metadataId, metadataId));
	if (options.contentRatingPolicy) conditions.push(buildContentRatingPolicyFilter(options.contentRatingPolicy));

	// A completion saved by the progress path leaves both a full-watch history
	// row and a `complete` event. Keep the history row and drop its event twin.
	const duplicateCompletion = notExists(
		databaseFactory
			.getClient()
			.select({ id: schema.watchedHistory.id })
			.from(schema.watchedHistory)
			.where(
				and(
					eq(schema.watchedHistory.profileId, schema.playbackEvents.profileId),
					eq(schema.watchedHistory.mediaFileId, schema.playbackEvents.mediaFileId),
					eq(schema.watchedHistory.isFullWatch, true),
					sql`abs(${schema.watchedHistory.watchedAt} - ${schema.playbackEvents.createdAt}) <= ${COMPLETION_MATCH_WINDOW_SECONDS}`,
				),
			),
	);
	conditions.push(or(ne(schema.playbackEvents.eventKind, "complete"), duplicateCompletion) ?? sql`1 = 1`);

	return databaseFactory
		.getClient()
		.select({
			id: schema.playbackEvents.id,
			source: sql<HistoryExportRow["source"]>`'event'`.as("source"),
			watchedAt: schema.playbackEvents.createdAt,
			title: schema.metadata.title,
			type: schema.metadata.type,
			releaseDate: schema.metadata.releaseDate,
			season: schema.seasons.seasonNumber,
			episode: schema.episodes.episodeNumber,
			position: schema.playbackEvents.position,
			duration: schema.playbackEvents.duration,
			completed: sql<boolean>`${schema.playbackEvents.eventKind} = 'complete'`.mapWith(Boolean).as("completed"),
		})
		.from(schema.playbackEvents)
		.innerJoin(schema.metadata, metadataOn(schema.playbackEvents.metadataId))
		.leftJoin(schema.mediaFiles, eq(schema.mediaFiles.id, schema.playbackEvents.mediaFileId))
		.leftJoin(schema.episodes, eq(schema.episodes.id, schema.mediaFiles.episodeId))
		.leftJoin(schema.seasons, eq(schema.seasons.id, schema.episodes.seasonId))
		.where(and(...conditions));
}

function toExportRow(row: {
	source: "history" | "event";
	watchedAt: Date;
	title: string;
	type: "movie" | "tv_show";
	releaseDate: string;
	season: number | null;
	episode: number | null;
	position: number | null;
	duration: number | null;
	completed: boolean;
}): HistoryExportRow {
	return {
		title: row.title,
		type: row.type,
		year: row.releaseDate ? row.releaseDate.slice(0, 4) : null,
		season: row.season,
		episode: row.episode,
		watchedAt: row.watchedAt.toISOString(),
		position: row.position,
		duration: row.duration,
		completed: row.completed,
		source: row.source,
	};
}

async function findPage(options: HistoryExportReaderOptions, cursor: CreatedAtCursor | undefined) {
	const combined = unionAll(historyArm(options), eventArm(options)).as("history_export_rows");
	const rows = await databaseFactory
		.getClient()
		.select()
		.from(combined)
		.where(cursor ? keysetWhere(combined.watchedAt, combined.id, cursor) : undefined)
		.orderBy(desc(combined.watchedAt), desc(combined.id))
		.limit(EXPORT_PAGE_SIZE + 1);

	const hasMore = rows.length > EXPORT_PAGE_SIZE;
	const page = hasMore ? rows.slice(0, EXPORT_PAGE_SIZE) : rows;
	const last = page.at(-1);

	return {
		rows: page.map((row) => toExportRow(row)),
		nextCursor: hasMore && last ? { createdAt: last.watchedAt.getTime(), id: last.id } : null,
	};
}

/** One profile's watch records, newest first, read a bounded page at a time. */
export async function* streamHistoryExportRows(options: HistoryExportReaderOptions): AsyncGenerator<HistoryExportRow> {
	let cursor: CreatedAtCursor | undefined;
	for (;;) {
		throwIfAborted(options.signal);
		const page = await findPage(options, cursor);
		for (const row of page.rows) {
			throwIfAborted(options.signal);
			yield row;
		}
		if (!page.nextCursor) return;
		cursor = page.nextCursor;
	}
}

/** One viewing row of a title's history; `id` is the underlying row for manual-entry removal. */
export interface TitleHistoryEntry {
	id: string;
	source: HistoryExportRow["source"];
	watchedAt: string;
	position: number | null;
	duration: number | null;
	completed: boolean;
	season: number | null;
	episode: number | null;
}

export interface TitleHistoryPageData {
	data: TitleHistoryEntry[];
	total: number;
	firstPlayedAt: string | null;
	lastPlayedAt: string | null;
}

export interface TitleHistoryReaderOptions extends HistoryExportReaderOptions {
	metadataId: string;
	limit: number;
	offset: number;
	/** Episode rows stay in the history but are folded into the title unless the caller asks for them. */
	includeEpisodes: boolean;
}

function toIso(value: Date | string | number | null | undefined): string | null {
	if (value === null || value === undefined) return null;
	return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/**
 * One title's viewings, newest first, with the totals a title page needs. The
 * history/event arms and their completion dedupe are the same ones the export
 * uses, narrowed to one metadata id (episodes share their show's metadata id).
 */
export async function findTitleHistoryPage(options: TitleHistoryReaderOptions): Promise<TitleHistoryPageData> {
	const { metadataId, limit, offset, includeEpisodes } = options;
	const combined = unionAll(historyArm(options, metadataId), eventArm(options, metadataId)).as("title_history_rows");

	const [rows, aggregates] = await Promise.all([
		databaseFactory.getClient().select().from(combined).orderBy(desc(combined.watchedAt), desc(combined.id)).limit(limit).offset(offset),
		databaseFactory
			.getClient()
			.select({ total: count(), first: min(combined.watchedAt), last: max(combined.watchedAt) })
			.from(combined),
	]);

	const stats = aggregates[0];
	return {
		data: rows.map((row) => ({
			id: row.id,
			source: row.source,
			watchedAt: row.watchedAt.toISOString(),
			position: row.position,
			duration: row.duration,
			completed: row.completed,
			season: includeEpisodes ? row.season : null,
			episode: includeEpisodes ? row.episode : null,
		})),
		total: stats?.total ?? 0,
		firstPlayedAt: toIso(stats?.first),
		lastPlayedAt: toIso(stats?.last),
	};
}
