import type { AdminDownloadJobsQuery, MetadataType } from "@reelvault/sdk/common";
import { and, asc, count, desc, eq, getTableColumns, gte, inArray, isNotNull, isNull, lt, lte, ne, sql } from "drizzle-orm";
import type { DownloadQuality, DownloadStatus } from "@/integrations/drizzle-orm/constants/downloads.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { anyOf, filterEquals, filterInArray, filterLike, parseIdList } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import { buildWhereConditions, type QueryMap } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { applySorting, withTiebreaker } from "@/integrations/drizzle-orm/query/parsing/sorting.parser";
import { defineRepository, defineTableAccess } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import { DomainError } from "@/utils/domain.errors";
import { parseDateBound } from "@/utils/time.utils";

export type DownloadRow = typeof schema.downloads.$inferSelect;
type DownloadInsert = Pick<
	typeof schema.downloads.$inferInsert,
	"profileId" | "mediaFileId" | "quality" | "status" | "progressPercent" | "sizeBytes" | "fileName"
>;
type DownloadUpdate = Partial<Pick<DownloadRow, "status" | "progressPercent" | "sizeBytes" | "fileName" | "errorText">>;

/** Bounds the list queries (admin/user download pages) — no unbounded selects. */
const MAX_LIST_ROWS = 500;

const downloads = defineTableAccess("downloads", {
	primaryKeyColumn: "id",
});

export type DownloadJobFilters = Pick<AdminDownloadJobsQuery, "q" | "profileId" | "status" | "from" | "to">;
export interface DownloadJobSorting {
	sortBy: NonNullable<AdminDownloadJobsQuery["sortBy"]>;
	sortOrder: "asc" | "desc";
}

const DOWNLOAD_SORT_DEFAULTS = { sortBy: "createdAt", sortOrder: "desc" } as const;

/** `q` searches the job id and the two human-facing text columns. */
export const downloadJobQueryMap: QueryMap<DownloadJobFilters, DownloadJobSorting> = {
	filters: {
		q: (value) => {
			const term = value.trim();
			if (!term) return anyOf();

			return anyOf(
				filterLike(downloads.table.id, term),
				filterLike(downloads.table.fileName, term),
				filterLike(downloads.table.errorText, term),
			);
		},
		profileId: (value) => filterInArray(downloads.table.profileId, parseIdList(value)),
		status: (value) => filterEquals(downloads.table.status, value),
		from: (value) => gte(downloads.table.createdAt, parseDateBound(value, "from")),
		to: (value) => lte(downloads.table.createdAt, parseDateBound(value, "to")),
	},
	orderBy: {
		createdAt: downloads.table.createdAt,
		updatedAt: downloads.table.updatedAt,
		status: downloads.table.status,
	},
	defaults: DOWNLOAD_SORT_DEFAULTS,
};

/** Downloads of one profile in one state — `processing` runs now, `pending` waits for a slot. */
async function countByProfileAndStatus(profileId: string, status: DownloadStatus): Promise<number> {
	return await downloads.count({ where: and(eq(downloads.table.profileId, profileId), eq(downloads.table.status, status)) });
}

/** A completed download whose watch record finished at least `days` ago; the join key is profile + media file. */
function watchedProgressJoin(days: number) {
	const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

	return and(
		eq(schema.playbackProgress.profileId, downloads.table.profileId),
		eq(schema.playbackProgress.mediaFileId, downloads.table.mediaFileId),
		eq(schema.playbackProgress.completed, true),
		lte(schema.playbackProgress.updatedAt, cutoff),
	);
}

/** Only finished, unpinned rows are candidates; a pin is a row in `download_pins`. */
function autoDeleteCandidateWhere() {
	return and(eq(downloads.table.status, "completed"), isNull(schema.downloadPins.downloadId));
}

/**
 * Downloads whose media file lives at the same source path. The artifact is keyed
 * by path and quality, and a multi-episode range file owns one row per episode, so
 * the media-file id alone would split one artifact into several references. The
 * episode-id predicate keeps the lookup on the matching partial path index.
 */
async function sameSourcePath(mediaFileId: string) {
	const [source] = await databaseFactory
		.getClient()
		.select({ filePath: schema.mediaFiles.filePath, episodeId: schema.mediaFiles.episodeId })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.id, mediaFileId))
		.limit(1);
	if (!source) return sql`0 = 1`;

	return inArray(
		downloads.table.mediaFileId,
		databaseFactory
			.getClient()
			.select({ id: schema.mediaFiles.id })
			.from(schema.mediaFiles)
			.where(
				and(
					eq(schema.mediaFiles.filePath, source.filePath),
					source.episodeId === null ? isNull(schema.mediaFiles.episodeId) : isNotNull(schema.mediaFiles.episodeId),
				),
			),
	);
}

export interface DownloadProfilePageQuery {
	profileId: string;
	limit: number;
	offset: number;
	status?: DownloadStatus | undefined;
	type?: "movie" | "series" | undefined;
	sortBy?: "createdAt" | "title" | "size" | "status" | "fileName" | undefined;
	sortOrder?: "asc" | "desc" | undefined;
	q?: string | undefined;
}

/** A job plus the title/episode facts the downloads page needs to label it. */
export type DownloadProfilePageRow = DownloadRow & {
	metadataId: string | null;
	mediaType: MetadataType | null;
	title: string | null;
	seasonNumber: number | null;
	episodeNumber: number | null;
	episodeTitle: string | null;
};

const PROFILE_SORT_COLUMNS = {
	createdAt: downloads.table.createdAt,
	title: schema.metadata.title,
	size: downloads.table.sizeBytes,
	status: downloads.table.status,
	fileName: downloads.table.fileName,
} as const;

/** `profileId` and `status` lead with the indexed columns; the joins only narrow an already-small page. */
function profilePageWhere(query: DownloadProfilePageQuery) {
	const conditions = [eq(downloads.table.profileId, query.profileId)];
	if (query.status) conditions.push(eq(downloads.table.status, query.status));
	if (query.type) conditions.push(eq(schema.metadata.type, query.type === "series" ? "tv_show" : "movie"));

	const term = query.q?.trim();
	if (term) {
		conditions.push(
			anyOf(
				filterLike(downloads.table.id, term),
				filterLike(downloads.table.fileName, term),
				filterLike(schema.metadata.title, term),
				filterLike(schema.episodes.title, term),
			),
		);
	}

	return and(...conditions);
}

const overrides = {
	async insert(values: DownloadInsert, tx?: DatabaseTransaction): Promise<DownloadRow> {
		const [row] = await downloads.insertReturning({ values, tx });
		if (!row) throw new DomainError("internal", "Failed to insert download", { code: "downloads.create_failed" });

		return row;
	},

	async findById(id: string): Promise<DownloadRow | undefined> {
		return await downloads.selectFirstById({ primaryId: id });
	},

	async findByProfile(profileId: string, limit = MAX_LIST_ROWS): Promise<DownloadRow[]> {
		return await databaseFactory
			.getClient()
			.select()
			.from(downloads.table)
			.where(eq(downloads.table.profileId, profileId))
			.orderBy(desc(downloads.table.createdAt))
			.limit(limit);
	},

	/** One page of every profile's downloads; the page and its COUNT share the same SQL filter. */
	async findPage(
		query: DownloadJobFilters & Pick<AdminDownloadJobsQuery, "sortBy" | "sortOrder"> & { limit: number; offset: number },
	): Promise<{ data: DownloadRow[]; total: number }> {
		const where = buildWhereConditions(query, downloadJobQueryMap.filters);
		const sortBy = query.sortBy ?? DOWNLOAD_SORT_DEFAULTS.sortBy;
		const sortOrder = query.sortOrder ?? DOWNLOAD_SORT_DEFAULTS.sortOrder;

		return await downloads.findOffsetPage({
			where,
			orderBy: applySorting(downloadJobQueryMap.orderBy[sortBy], sortOrder),
			limit: query.limit,
			offset: query.offset,
			tiebreakerOrder: sortOrder,
		});
	},

	/**
	 * One page of one profile's downloads. The filter leads with the profile and status indexes, and the id tiebreaker
	 * keeps equal sort keys in a stable order across pages.
	 */
	async findProfilePage(query: DownloadProfilePageQuery): Promise<{ data: DownloadProfilePageRow[]; total: number }> {
		const where = profilePageWhere(query);
		const sortBy = query.sortBy ?? DOWNLOAD_SORT_DEFAULTS.sortBy;
		const sortOrder = query.sortOrder ?? DOWNLOAD_SORT_DEFAULTS.sortOrder;
		const orderColumn = PROFILE_SORT_COLUMNS[sortBy];
		const order = withTiebreaker(sortOrder === "asc" ? asc(orderColumn) : desc(orderColumn), downloads.table.id, sortOrder);
		const columns = {
			...getTableColumns(downloads.table),
			metadataId: schema.metadata.id,
			mediaType: schema.metadata.type,
			title: schema.metadata.title,
			seasonNumber: schema.seasons.seasonNumber,
			episodeNumber: schema.episodes.episodeNumber,
			episodeTitle: schema.episodes.title,
		};

		const client = databaseFactory.getClient();
		// Both queries share the joins so the page and its COUNT see the same rows; each join is on a primary key.
		const [rows, totals] = await Promise.all([
			client
				.select(columns)
				.from(downloads.table)
				.leftJoin(schema.mediaFiles, eq(downloads.table.mediaFileId, schema.mediaFiles.id))
				.leftJoin(schema.metadata, eq(schema.mediaFiles.metadataId, schema.metadata.id))
				.leftJoin(schema.episodes, eq(schema.mediaFiles.episodeId, schema.episodes.id))
				.leftJoin(schema.seasons, eq(schema.episodes.seasonId, schema.seasons.id))
				.where(where)
				.orderBy(order)
				.limit(query.limit)
				.offset(query.offset),
			client
				.select({ total: count() })
				.from(downloads.table)
				.leftJoin(schema.mediaFiles, eq(downloads.table.mediaFileId, schema.mediaFiles.id))
				.leftJoin(schema.metadata, eq(schema.mediaFiles.metadataId, schema.metadata.id))
				.leftJoin(schema.episodes, eq(schema.mediaFiles.episodeId, schema.episodes.id))
				.leftJoin(schema.seasons, eq(schema.episodes.seasonId, schema.seasons.id))
				.where(where),
		]);

		return { data: rows, total: totals[0]?.total ?? 0 };
	},

	/** Downloads per status across every profile for the current non-status filters (a facet excludes its own filter). */
	async countByStatus(filters?: DownloadJobFilters): Promise<Record<DownloadStatus, number>> {
		const where = buildWhereConditions(filters ? { ...filters, status: undefined } : undefined, downloadJobQueryMap.filters);
		const rows = await databaseFactory
			.getClient()
			.select({ status: downloads.table.status, count: count() })
			.from(downloads.table)
			.where(where)
			.groupBy(downloads.table.status);
		const counts: Record<DownloadStatus, number> = { pending: 0, processing: 0, completed: 0, failed: 0, cancelled: 0 };
		for (const row of rows) counts[row.status] = row.count;

		return counts;
	},

	/** The ids among `ids` that still have a download row. */
	async findExistingIds(ids: readonly string[]): Promise<Set<string>> {
		return await downloads.findExistingIds(ids);
	},

	/** Active (pending/processing) rows across profiles — the boot reconciliation source. */
	async findByStatuses(statuses: readonly DownloadStatus[], limit = MAX_LIST_ROWS): Promise<DownloadRow[]> {
		if (statuses.length === 0) return [];

		return await databaseFactory
			.getClient()
			.select()
			.from(downloads.table)
			.where(inArray(downloads.table.status, [...statuses]))
			.orderBy(asc(downloads.table.createdAt))
			.limit(limit);
	},

	async findExpired(retentionDays: number, limit = 500): Promise<DownloadRow[]> {
		const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;

		return await databaseFactory
			.getClient()
			.select()
			.from(downloads.table)
			.where(and(inArray(downloads.table.status, ["completed", "failed", "cancelled"]), lt(downloads.table.updatedAt, new Date(cutoff))))
			.orderBy(asc(downloads.table.updatedAt))
			.limit(limit);
	},

	/** Completed downloads whose watched record is older than the auto-delete window, oldest watch first. */
	async findWatchedExpired(days: number, limit = 500): Promise<DownloadRow[]> {
		return await databaseFactory
			.getClient()
			.select(getTableColumns(downloads.table))
			.from(downloads.table)
			.innerJoin(schema.playbackProgress, watchedProgressJoin(days))
			.leftJoin(schema.downloadPins, eq(schema.downloadPins.downloadId, downloads.table.id))
			.where(autoDeleteCandidateWhere())
			.orderBy(asc(schema.playbackProgress.updatedAt), asc(downloads.table.id))
			.limit(limit);
	},

	/** Preview count of the exact rows `findWatchedExpired` would delete, without a limit. */
	async countWatchedExpired(days: number): Promise<number> {
		const [row] = await databaseFactory
			.getClient()
			.select({ total: count() })
			.from(downloads.table)
			.innerJoin(schema.playbackProgress, watchedProgressJoin(days))
			.leftJoin(schema.downloadPins, eq(schema.downloadPins.downloadId, downloads.table.id))
			.where(autoDeleteCandidateWhere());

		return row?.total ?? 0;
	},

	async pin(id: string): Promise<void> {
		await databaseFactory.getClient().insert(schema.downloadPins).values({ downloadId: id }).onConflictDoNothing();
	},

	async unpin(id: string): Promise<void> {
		await databaseFactory.getClient().delete(schema.downloadPins).where(eq(schema.downloadPins.downloadId, id));
	},

	async isPinned(id: string): Promise<boolean> {
		const rows = await databaseFactory
			.getClient()
			.select({ downloadId: schema.downloadPins.downloadId })
			.from(schema.downloadPins)
			.where(eq(schema.downloadPins.downloadId, id))
			.limit(1);

		return rows.length > 0;
	},

	/** The pinned ids among `ids`, for projecting pin state onto a page of downloads. */
	async findPinnedIds(ids: readonly string[]): Promise<Set<string>> {
		if (ids.length === 0) return new Set();

		const rows = await databaseFactory
			.getClient()
			.select({ downloadId: schema.downloadPins.downloadId })
			.from(schema.downloadPins)
			.where(inArray(schema.downloadPins.downloadId, [...ids]));

		return new Set(rows.map((row) => row.downloadId));
	},

	async storageUsedByProfile(profileId: string): Promise<number> {
		const rows = await databaseFactory
			.getClient()
			.select({ used: sql<number>`coalesce(sum(${downloads.table.sizeBytes}), 0)` })
			.from(downloads.table)
			.where(and(eq(downloads.table.profileId, profileId), eq(downloads.table.status, "completed")));

		return rows[0]?.used ?? 0;
	},

	/** Downloads of the profile that run right now: they hold its running slots. */
	async countProcessingByProfile(profileId: string): Promise<number> {
		return await countByProfileAndStatus(profileId, "processing");
	},

	/** Downloads of the profile waiting for a running slot. */
	async countPendingByProfile(profileId: string): Promise<number> {
		return await countByProfileAndStatus(profileId, "pending");
	},

	/** Media files the profile already has a row for (any status) — a smart queue never duplicates them. */
	async findExistingByProfileAndMedia(profileId: string, mediaFileIds: readonly string[]): Promise<Set<string>> {
		if (mediaFileIds.length === 0) return new Set();

		const rows = await databaseFactory
			.getClient()
			.select({ mediaFileId: downloads.table.mediaFileId })
			.from(downloads.table)
			.where(and(eq(downloads.table.profileId, profileId), inArray(downloads.table.mediaFileId, [...mediaFileIds])));

		return new Set(rows.map((row) => row.mediaFileId));
	},

	/** True while the profile has this file waiting or running: a second copy of the same download would repeat the work. */
	async hasActiveByProfileAndMedia(profileId: string, mediaFileId: string): Promise<boolean> {
		return await downloads.isExists({
			where: and(
				eq(downloads.table.profileId, profileId),
				eq(downloads.table.mediaFileId, mediaFileId),
				inArray(downloads.table.status, ["pending", "processing"]),
			),
		});
	},

	/**
	 * True while any profile has this source path at this quality waiting or running.
	 * A second run would write the same file another profile is reading.
	 */
	async hasActiveByMediaAndQuality(mediaFileId: string, quality: DownloadQuality): Promise<boolean> {
		return await downloads.isExists({
			where: and(
				await sameSourcePath(mediaFileId),
				eq(downloads.table.quality, quality),
				inArray(downloads.table.status, ["pending", "processing"]),
			),
		});
	},

	/** A finished row for this source path and quality: another profile reuses its MP4 instead of transcoding again. */
	async findCompletedByMediaAndQuality(mediaFileId: string, quality: DownloadQuality): Promise<DownloadRow | undefined> {
		return await downloads.selectFirst({
			where: and(await sameSourcePath(mediaFileId), eq(downloads.table.quality, quality), eq(downloads.table.status, "completed")),
		});
	},

	/** True while a completed row other than `downloadId` serves the same source path at the same quality. */
	async hasOtherCompletedByMediaAndQuality(mediaFileId: string, quality: DownloadQuality, downloadId: string): Promise<boolean> {
		return await downloads.isExists({
			where: and(
				await sameSourcePath(mediaFileId),
				eq(downloads.table.quality, quality),
				eq(downloads.table.status, "completed"),
				ne(downloads.table.id, downloadId),
			),
		});
	},

	/** The profile's waiting downloads, oldest first: the next ones to start as running slots free up. */
	async findPendingByProfile(profileId: string, limit: number): Promise<DownloadRow[]> {
		return await databaseFactory
			.getClient()
			.select()
			.from(downloads.table)
			.where(and(eq(downloads.table.profileId, profileId), eq(downloads.table.status, "pending")))
			.orderBy(asc(downloads.table.createdAt), asc(downloads.table.id))
			.limit(limit);
	},

	/**
	 * Moves a waiting download to `processing`, but only while its profile has a free running slot. The check and the
	 * update are one statement, so two workers cannot both take the last slot. False means it did not start.
	 */
	async claimForProcessing(id: string, profileId: string, maxRunning: number): Promise<boolean> {
		const runningInProfile = databaseFactory
			.getClient()
			.select({ count: count() })
			.from(downloads.table)
			.where(and(eq(downloads.table.profileId, profileId), eq(downloads.table.status, "processing")));
		const result = await databaseFactory
			.getClient()
			.update(downloads.table)
			.set({ status: "processing" })
			.where(and(eq(downloads.table.id, id), eq(downloads.table.status, "pending"), sql`(${runningInProfile}) < ${maxRunning}`));

		return result.changes > 0;
	},

	async update(id: string, values: DownloadUpdate): Promise<void> {
		await downloads.update({ primaryId: id, values });
	},

	/** Finishes a processing download; false means a cancel, delete or other terminal write won the race. */
	async completeProcessing(id: string, sizeBytes: number): Promise<boolean> {
		const result = await databaseFactory
			.getClient()
			.update(downloads.table)
			.set({ status: "completed", progressPercent: 100, sizeBytes })
			.where(and(eq(downloads.table.id, id), eq(downloads.table.status, "processing")));

		return result.changes > 0;
	},

	/** Fails a pending or processing download; a terminal row is left untouched. */
	async failIfActive(id: string, errorText: string): Promise<boolean> {
		const result = await databaseFactory
			.getClient()
			.update(downloads.table)
			.set({ status: "failed", errorText })
			.where(and(eq(downloads.table.id, id), inArray(downloads.table.status, ["pending", "processing"])));

		return result.changes > 0;
	},

	/** Cancels any row that has not completed, returning it so its current file name can be removed. */
	async cancelIfNotCompleted(id: string): Promise<DownloadRow | null> {
		const [row] = await databaseFactory
			.getClient()
			.update(downloads.table)
			.set({ status: "cancelled" })
			.where(and(eq(downloads.table.id, id), ne(downloads.table.status, "completed")))
			.returning();

		return row ?? null;
	},

	/** Resets a pending or processing row for retry; false means a cancel, delete or terminal write won the race. */
	async requeueIfActive(id: string): Promise<boolean> {
		const result = await databaseFactory
			.getClient()
			.update(downloads.table)
			.set({ status: "pending", errorText: null })
			.where(and(eq(downloads.table.id, id), inArray(downloads.table.status, ["pending", "processing"])));

		return result.changes > 0;
	},

	/** Hands a download that failed mid-run back to `pending`, unless a cancel, delete or failure was written meanwhile. */
	async releaseClaim(id: string): Promise<void> {
		await databaseFactory
			.getClient()
			.update(downloads.table)
			.set({ status: "pending" })
			.where(and(eq(downloads.table.id, id), eq(downloads.table.status, "processing")));
	},

	async delete(id: string): Promise<void> {
		await downloads.delete({ primaryId: id });
	},
};

export const downloadsRepository = defineRepository(downloads, overrides);
