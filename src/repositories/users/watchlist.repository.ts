import type { WatchlistCounts, WatchlistFilters, WatchlistSorting } from "@reelvault/sdk/common";
import { and, count, eq, exists, inArray, notExists, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import {
	filterEquals,
	filterGte,
	filterLte,
	filterM2M,
	parseCommaSeparated,
} from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import { buildWhereConditions, type QueryMap } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { definePagedFind } from "@/integrations/drizzle-orm/query/table-access/reads.reader";
import { defineRepository, defineTableAccess } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import {
	buildContentRatingPolicyFilter,
	buildQFilter,
	type ContentRatingPolicyFilter,
} from "@/repositories/catalog/metadata-filters.utils";
import { coerceBoolean } from "@/utils/types/type.utils";

const watchlist = defineTableAccess("watchlist", {
	primaryKeyColumn: "id",
});

/** `watched` is scoped to the viewer profile; the query-string value never carries a profile id. */
export type WatchlistRepositoryFilters = Omit<WatchlistFilters, "watched" | "type"> & {
	type?: WatchlistFilters["type"] | undefined;
	watched?: { profileId: string; watched: NonNullable<WatchlistFilters["watched"]> } | undefined;
	/** Server-derived rating ceiling; deliberately not a public filter key. */
	contentRatingPolicy?: ContentRatingPolicyFilter | undefined;
};

/** Correlated metadata probe: every catalog filter stays usable by COUNT without a join. */
function metadataMatches(condition: SQL): SQL {
	return exists(
		databaseFactory
			.getClient()
			.select({ one: sql`1` })
			.from(schema.metadata)
			.where(and(eq(schema.metadata.id, watchlist.table.metadataId), condition)),
	);
}

/** Sort probe: reads a catalog column without joining it into the page projection or the count. */
function metadataValue(column: SQLiteColumn): SQL {
	return sql`(SELECT ${column} FROM ${schema.metadata} WHERE ${schema.metadata.id} = ${watchlist.table.metadataId})`;
}

function watchedMatches({ profileId, watched }: { profileId: string; watched: boolean | string }): SQL {
	const probe = databaseFactory
		.getClient()
		.select({ one: sql`1` })
		.from(schema.mediaFiles)
		.innerJoin(schema.playbackProgress, eq(schema.playbackProgress.mediaFileId, schema.mediaFiles.id))
		.where(
			and(
				eq(schema.mediaFiles.metadataId, watchlist.table.metadataId),
				eq(schema.playbackProgress.profileId, profileId),
				eq(schema.playbackProgress.completed, true),
			),
		);

	return coerceBoolean(watched) ? exists(probe) : notExists(probe);
}

export const watchlistQueryMap: QueryMap<WatchlistRepositoryFilters, WatchlistSorting> = {
	filters: {
		profileId: (value: string) => filterEquals(schema.watchlist.profileId, value),
		metadataId: (value: string) => filterEquals(schema.watchlist.metadataId, value),
		// FTS5 candidates keep the probe bounded; an empty term matches no rows.
		q: (value: string) => metadataMatches(buildQFilter(value) ?? sql`1 = 0`),
		type: (value: "movie" | "tv_show") => metadataMatches(eq(schema.metadata.type, value)),
		libraryIds: (value: string) =>
			filterM2M(
				watchlist.table.metadataId,
				parseCommaSeparated(value),
				schema.mediaFiles,
				schema.mediaFiles.metadataId,
				schema.mediaFiles.libraryId,
			),
		genreIds: (value: string) =>
			filterM2M(
				watchlist.table.metadataId,
				parseCommaSeparated(value),
				schema.metadataGenres,
				schema.metadataGenres.metadataId,
				schema.metadataGenres.genreId,
			),
		yearFrom: (value: number) => metadataMatches(filterGte(schema.metadata.releaseDate, `${value}-01-01`)),
		yearTo: (value: number) => metadataMatches(filterLte(schema.metadata.releaseDate, `${value}-12-31`)),
		watched: ({ profileId, watched }) => watchedMatches({ profileId, watched }),
		contentRatingPolicy: (value: ContentRatingPolicyFilter) => metadataMatches(buildContentRatingPolicyFilter(value)),
	},
	orderBy: {
		createdAt: schema.watchlist.createdAt,
		updatedAt: schema.watchlist.updatedAt,
		title: sql`${metadataValue(schema.metadata.title)} COLLATE NOCASE`,
		year: sql`substr(${metadataValue(schema.metadata.releaseDate)}, 1, 4)`,
		releaseDate: metadataValue(schema.metadata.releaseDate),
	},
	defaults: { sortBy: "createdAt", sortOrder: "desc" },
};

const overrides = {
	async remove(profileId: string, metadataId: string): Promise<void> {
		await getWatchlistRepository().delete({
			where: and(eq(watchlist.table.profileId, profileId), eq(watchlist.table.metadataId, metadataId)),
		});
	},

	/** Adds the titles that are not on the watchlist yet; returns how many were added. */
	async insertMany(profileId: string, metadataIds: readonly string[]): Promise<number> {
		if (metadataIds.length === 0) return 0;

		const inserted = await databaseFactory
			.getClient()
			.insert(watchlist.table)
			.values(metadataIds.map((metadataId) => ({ profileId, metadataId })))
			.onConflictDoNothing()
			.returning({ id: watchlist.table.id });

		return inserted.length;
	},

	/** Removes the given titles from the watchlist; returns how many were removed. */
	async removeMany(profileId: string, metadataIds: readonly string[]): Promise<number> {
		if (metadataIds.length === 0) return 0;

		const removed = await mapChunked([...metadataIds], (idChunk) =>
			databaseFactory
				.getClient()
				.delete(watchlist.table)
				.where(and(eq(watchlist.table.profileId, profileId), inArray(watchlist.table.metadataId, idChunk)))
				.returning({ id: watchlist.table.id }),
		);

		return removed.length;
	},

	/** Empties the watchlist of one profile; returns the removed title ids. */
	async clear(profileId: string): Promise<string[]> {
		const removed = await databaseFactory
			.getClient()
			.delete(watchlist.table)
			.where(eq(watchlist.table.profileId, profileId))
			.returning({ metadataId: watchlist.table.metadataId });

		return removed.map((row) => row.metadataId).toSorted();
	},

	async isWatchlisted(profileId: string, metadataId: string): Promise<boolean> {
		return await getWatchlistRepository().isExists({
			where: and(eq(watchlist.table.profileId, profileId), eq(watchlist.table.metadataId, metadataId)),
		});
	},

	/** Returns the subset of `metadataIds` that are on the profile's watchlist. */
	async findWatchlistedIds(profileId: string, metadataIds: readonly string[]): Promise<Set<string>> {
		if (metadataIds.length === 0) return new Set();

		const rows = await mapChunked([...metadataIds], (idChunk) =>
			databaseFactory
				.getClient()
				.select({ metadataId: watchlist.table.metadataId })
				.from(watchlist.table)
				.where(and(eq(watchlist.table.profileId, profileId), inArray(watchlist.table.metadataId, idChunk))),
		);

		return new Set(rows.map((row) => row.metadataId));
	},

	/** Profiles (with their owning user) that have this metadata row on their watchlist. */
	async findProfilesByMetadataId(metadataId: string): Promise<Array<{ profileId: string; userId: string }>> {
		return await databaseFactory
			.getClient()
			.select({ profileId: watchlist.table.profileId, userId: schema.profiles.userId })
			.from(watchlist.table)
			.innerJoin(schema.profiles, eq(schema.profiles.id, watchlist.table.profileId))
			.where(eq(watchlist.table.metadataId, metadataId));
	},

	/** Per-type totals for the same filtered set as `findPage`, except the `type` filter itself. */
	async countByType(filters: WatchlistRepositoryFilters): Promise<WatchlistCounts> {
		const where = buildWhereConditions({ ...filters, type: undefined }, watchlistQueryMap.filters);
		const rows = await databaseFactory
			.getClient()
			.select({ type: schema.metadata.type, count: count() })
			.from(watchlist.table)
			.innerJoin(schema.metadata, eq(schema.metadata.id, watchlist.table.metadataId))
			.where(where)
			.groupBy(schema.metadata.type);
		const counts: WatchlistCounts = { movie: 0, tv_show: 0 };
		for (const row of rows) {
			switch (row.type) {
				case "movie":
					counts.movie = row.count;
					break;
				case "tv_show":
					counts.tv_show = row.count;
					break;
			}
		}

		return counts;
	},

	findPage: definePagedFind({
		access: watchlist,
		queryMap: watchlistQueryMap,
		findMany: (params) => watchlist.findMany(params),
	}),
};

export const watchlistRepository = defineRepository(watchlist, overrides);

/** Methods dispatch through the singleton: the lint rule forbids referencing the const before its definition. */
function getWatchlistRepository() {
	return watchlistRepository;
}
