import { and, eq, inArray, sql } from "drizzle-orm";
import type { SelectedFieldsFlat, SQLiteColumn, SQLiteInsertValue, SQLiteTable } from "drizzle-orm/sqlite-core";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { forEachChunked, mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";

import { applyMetadataStats } from "./metadata-stats.repository";
import { refreshSortKeys } from "./sort-key.writer";

export interface MetadataSummary {
	id: string;
	title: string;
	type: "movie" | "tv_show";
	releaseDate: string;
	stableKey: string;
	primaryProviderId: string | null;
}

export interface MergeMediaFile {
	id: string;
	metadataId: string;
	libraryId: string;
	filePath: string;
	fileName: string;
	movieId: string | null;
	episodeId: string | null;
	updatedAt: Date;
}

export interface MergeSeason {
	id: string;
	metadataId: string;
	seasonNumber: number;
	stableKey: string;
	name: string | null;
	airDate: string | null;
}

export interface MergeEpisode {
	id: string;
	seasonId: string;
	episodeType: string;
	episodeNumber: number;
	stableKey: string;
	title: string | null;
	airDate: string | null;
}

export interface MergeMovie {
	id: string;
	metadataId: string;
}

export interface ExternalIdRow {
	metadataId: string;
	identifierType: string;
	identifier: string;
}

export interface ProviderLinkRow {
	metadataId: string;
	providerId: string;
	name: string;
	externalId: string;
	entityType: string;
}

export interface CollectionRow {
	metadataId: string;
	collectionId: string;
	sortOrder: number;
}

export interface ProviderRatingRow {
	metadataId: string;
	source: string;
	label: string | null;
	value: number;
	votes: number;
	maxValue: number;
	url: string | null;
}

export interface ProfileMetadataRow {
	metadataId: string;
	profileId: string;
}

/** One playlist's hold on a title, for merge/split transfers. */
export interface PlaylistMembershipRow {
	metadataId: string;
	playlistId: string;
}

export interface UserRatingRow extends ProfileMetadataRow {
	rating: number;
}

export interface LibrarySummary {
	id: string;
	name: string;
}

export interface MetadataIdentity {
	title: string;
	type: string;
	releaseDate: string;
}

const client = (tx?: DatabaseTransaction) => databaseFactory.getClient({ tx });

/** One chunk of `select ... where fk in (...)`; `mapChunked` owns the chunking. */
function selectByFk<TSelection extends SelectedFieldsFlat>(
	table: SQLiteTable,
	fk: SQLiteColumn,
	selection: TSelection,
	chunk: string[],
	tx?: DatabaseTransaction,
) {
	return client(tx).select(selection).from(table).where(inArray(fk, chunk));
}

/** Chunked update or delete keyed by an id column, shared by the repoint and prune writes. */
async function mutateIdsChunked(
	table: SQLiteTable,
	fk: SQLiteColumn,
	ids: readonly string[],
	values: Record<string, string | null | undefined> | "delete",
	tx?: DatabaseTransaction,
): Promise<void> {
	if (ids.length === 0) return;
	await forEachChunked([...ids], (chunk) => {
		if (values === "delete") return client(tx).delete(table).where(inArray(fk, chunk));

		return client(tx).update(table).set(values).where(inArray(fk, chunk));
	});
}

/** Chunked `count(*) group by fk` returned as a map, shared by the two playback counters. */
async function countByFkChunked(
	fk: SQLiteColumn,
	table: SQLiteTable,
	ids: readonly string[],
	tx?: DatabaseTransaction,
): Promise<Map<string, number>> {
	const rows = await mapChunked([...ids], (chunk) =>
		client(tx)
			.select({ id: sql<string>`${fk}`, count: sql<number>`count(*)`.mapWith(Number) })
			.from(table)
			.where(inArray(fk, chunk))
			.groupBy(fk),
	);

	return new Map(rows.map((row) => [row.id, row.count]));
}

export async function findMetadataByIds(ids: readonly string[], tx?: DatabaseTransaction): Promise<MetadataSummary[]> {
	return await mapChunked([...ids], (chunk) =>
		selectByFk(
			schema.metadata,
			schema.metadata.id,
			{
				id: schema.metadata.id,
				title: schema.metadata.title,
				type: schema.metadata.type,
				releaseDate: schema.metadata.releaseDate,
				stableKey: schema.metadata.stableKey,
				primaryProviderId: schema.metadata.primaryProviderId,
			},
			chunk,
			tx,
		),
	);
}

export async function findMetadataByIdentities(identities: readonly MetadataIdentity[], tx?: DatabaseTransaction): Promise<Set<string>> {
	if (identities.length === 0) return new Set();

	const keys = new Set(identities.map((item) => `${item.title}\u0000${item.type}\u0000${item.releaseDate}`));
	const titles = [...new Set(identities.map((item) => item.title))];
	const rows = await mapChunked([...titles], (chunk) =>
		selectByFk(
			schema.metadata,
			schema.metadata.title,
			{
				title: schema.metadata.title,
				type: schema.metadata.type,
				releaseDate: schema.metadata.releaseDate,
			},
			chunk,
			tx,
		),
	);
	const found = new Set<string>();
	for (const row of rows) found.add(`${row.title}\u0000${row.type}\u0000${row.releaseDate}`);
	return new Set([...keys].filter((key) => found.has(key)));
}

export async function findMediaFilesByMetadata(ids: readonly string[], tx?: DatabaseTransaction): Promise<MergeMediaFile[]> {
	return await mapChunked([...ids], (chunk) =>
		selectByFk(
			schema.mediaFiles,
			schema.mediaFiles.metadataId,
			{
				id: schema.mediaFiles.id,
				metadataId: schema.mediaFiles.metadataId,
				libraryId: schema.mediaFiles.libraryId,
				filePath: schema.mediaFiles.filePath,
				fileName: schema.mediaFiles.fileName,
				movieId: schema.mediaFiles.movieId,
				episodeId: schema.mediaFiles.episodeId,
				updatedAt: schema.mediaFiles.updatedAt,
			},
			chunk,
			tx,
		),
	);
}

export async function findSeasonsByMetadata(ids: readonly string[], tx?: DatabaseTransaction): Promise<MergeSeason[]> {
	return await mapChunked([...ids], (chunk) =>
		selectByFk(
			schema.seasons,
			schema.seasons.metadataId,
			{
				id: schema.seasons.id,
				metadataId: schema.seasons.metadataId,
				seasonNumber: schema.seasons.seasonNumber,
				stableKey: schema.seasons.stableKey,
				name: schema.seasons.name,
				airDate: schema.seasons.airDate,
			},
			chunk,
			tx,
		),
	);
}

export async function findEpisodesBySeasons(ids: readonly string[], tx?: DatabaseTransaction): Promise<MergeEpisode[]> {
	return await mapChunked([...ids], (chunk) =>
		selectByFk(
			schema.episodes,
			schema.episodes.seasonId,
			{
				id: schema.episodes.id,
				seasonId: schema.episodes.seasonId,
				episodeType: schema.episodes.episodeType,
				episodeNumber: schema.episodes.episodeNumber,
				stableKey: schema.episodes.stableKey,
				title: schema.episodes.title,
				airDate: schema.episodes.airDate,
			},
			chunk,
			tx,
		),
	);
}

export async function findMoviesByMetadata(ids: readonly string[], tx?: DatabaseTransaction): Promise<MergeMovie[]> {
	return await mapChunked([...ids], (chunk) =>
		selectByFk(
			schema.movies,
			schema.movies.metadataId,
			{
				id: schema.movies.id,
				metadataId: schema.movies.metadataId,
			},
			chunk,
			tx,
		),
	);
}

export async function findExternalIdsByMetadata(ids: readonly string[], tx?: DatabaseTransaction): Promise<ExternalIdRow[]> {
	return await mapChunked([...ids], (chunk) =>
		selectByFk(
			schema.metadataExternalIds,
			schema.metadataExternalIds.metadataId,
			{
				metadataId: schema.metadataExternalIds.metadataId,
				identifierType: schema.metadataExternalIds.identifierType,
				identifier: schema.metadataExternalIds.identifier,
			},
			chunk,
			tx,
		),
	);
}

export async function findProviderLinksByMetadata(ids: readonly string[], tx?: DatabaseTransaction): Promise<ProviderLinkRow[]> {
	return await mapChunked([...ids], (chunk) =>
		client(tx)
			.select({
				metadataId: schema.metadataProviders.metadataId,
				providerId: schema.metadataProviders.providerId,
				name: schema.providers.name,
				externalId: schema.providers.externalId,
				entityType: schema.providers.entityType,
			})
			.from(schema.metadataProviders)
			.innerJoin(schema.providers, eq(schema.metadataProviders.providerId, schema.providers.id))
			.where(inArray(schema.metadataProviders.metadataId, chunk)),
	);
}

export async function findCollectionsByMetadata(ids: readonly string[], tx?: DatabaseTransaction): Promise<CollectionRow[]> {
	return await mapChunked([...ids], (chunk) =>
		selectByFk(
			schema.metadataCollections,
			schema.metadataCollections.metadataId,
			{
				metadataId: schema.metadataCollections.metadataId,
				collectionId: schema.metadataCollections.collectionId,
				sortOrder: schema.metadataCollections.sortOrder,
			},
			chunk,
			tx,
		),
	);
}

export async function findProviderRatingsByMetadata(ids: readonly string[], tx?: DatabaseTransaction): Promise<ProviderRatingRow[]> {
	return await mapChunked([...ids], (chunk) =>
		selectByFk(
			schema.metadataRatings,
			schema.metadataRatings.metadataId,
			{
				metadataId: sql<string>`${schema.metadataRatings.metadataId}`,
				source: schema.metadataRatings.source,
				label: schema.metadataRatings.label,
				value: schema.metadataRatings.value,
				votes: schema.metadataRatings.votes,
				maxValue: schema.metadataRatings.maxValue,
				url: schema.metadataRatings.url,
			},
			chunk,
			tx,
		),
	);
}

export async function findPlaylistItemsByMetadata(ids: readonly string[], tx?: DatabaseTransaction): Promise<PlaylistMembershipRow[]> {
	return await mapChunked([...ids], (chunk) =>
		selectByFk(
			schema.playlistItems,
			schema.playlistItems.metadataId,
			{
				metadataId: schema.playlistItems.metadataId,
				playlistId: schema.playlistItems.playlistId,
			},
			chunk,
			tx,
		),
	);
}

export async function findUserRatingsByMetadata(ids: readonly string[], tx?: DatabaseTransaction): Promise<UserRatingRow[]> {
	return await mapChunked([...ids], (chunk) =>
		selectByFk(
			schema.userRatings,
			schema.userRatings.metadataId,
			{
				metadataId: schema.userRatings.metadataId,
				profileId: schema.userRatings.profileId,
				rating: schema.userRatings.rating,
			},
			chunk,
			tx,
		),
	);
}

export async function countProgressByMediaFiles(ids: readonly string[], tx?: DatabaseTransaction): Promise<Map<string, number>> {
	return await countByFkChunked(schema.playbackProgress.mediaFileId, schema.playbackProgress, ids, tx);
}

export async function countHistoryByMediaFiles(ids: readonly string[], tx?: DatabaseTransaction): Promise<Map<string, number>> {
	return await countByFkChunked(schema.watchedHistory.mediaFileId, schema.watchedHistory, ids, tx);
}

export async function findLibrariesByIds(ids: readonly string[], tx?: DatabaseTransaction): Promise<LibrarySummary[]> {
	return await mapChunked([...ids], (chunk) =>
		selectByFk(
			schema.libraries,
			schema.libraries.id,
			{
				id: schema.libraries.id,
				name: schema.libraries.name,
			},
			chunk,
			tx,
		),
	);
}

export async function insertMetadataRows(
	rows: Array<{
		id: string;
		stableKey: string;
		title: string;
		type: "movie" | "tv_show";
		releaseDate: string;
		primaryProviderId: string | null;
	}>,
	tx?: DatabaseTransaction,
): Promise<void> {
	if (rows.length === 0) return;
	await client(tx).insert(schema.metadata).values(rows);
	await refreshSortKeys(
		rows.map((row) => row.id),
		tx,
	);
	await applyMetadataStats(
		rows.map((row) => ({ type: row.type, matchScore: null, hasMissingTranslation: false })),
		1,
		tx,
	);
}

export async function insertMovieRows(
	rows: Array<{ id: string; metadataId: string; stableKey: string }>,
	tx?: DatabaseTransaction,
): Promise<void> {
	if (rows.length === 0) return;
	await client(tx).insert(schema.movies).values(rows);
}

export async function updateMediaFiles(
	ids: readonly string[],
	values: { metadataId?: string; movieId?: string | null; episodeId?: string | null },
	tx?: DatabaseTransaction,
): Promise<void> {
	await mutateIdsChunked(schema.mediaFiles, schema.mediaFiles.id, ids, values, tx);
}

export async function updateMediaFilesByEpisodeIds(
	sourceEpisodeIds: readonly string[],
	targetEpisodeId: string,
	targetMetadataId: string,
	tx?: DatabaseTransaction,
): Promise<void> {
	await mutateIdsChunked(
		schema.mediaFiles,
		schema.mediaFiles.episodeId,
		sourceEpisodeIds,
		{
			metadataId: targetMetadataId,
			episodeId: targetEpisodeId,
		},
		tx,
	);
}

export async function updateSeasonMetadataIds(ids: readonly string[], metadataId: string, tx?: DatabaseTransaction): Promise<void> {
	await mutateIdsChunked(schema.seasons, schema.seasons.id, ids, { metadataId }, tx);
}

export async function updateEpisodeSeasonIds(ids: readonly string[], seasonId: string, tx?: DatabaseTransaction): Promise<void> {
	await mutateIdsChunked(schema.episodes, schema.episodes.id, ids, { seasonId }, tx);
}

export async function deleteEpisodeRows(ids: readonly string[], tx?: DatabaseTransaction): Promise<void> {
	await mutateIdsChunked(schema.episodes, schema.episodes.id, ids, "delete", tx);
}

export async function deleteSeasonRows(ids: readonly string[], tx?: DatabaseTransaction): Promise<void> {
	await mutateIdsChunked(schema.seasons, schema.seasons.id, ids, "delete", tx);
}

export async function deleteMovieRows(ids: readonly string[], tx?: DatabaseTransaction): Promise<void> {
	await mutateIdsChunked(schema.movies, schema.movies.id, ids, "delete", tx);
}

export async function insertExternalIdRows(rows: ExternalIdRow[], tx?: DatabaseTransaction): Promise<void> {
	await insertIgnoring(schema.metadataExternalIds, rows, tx);
}

export async function insertProviderLinkRows(
	rows: Array<{ metadataId: string; providerId: string }>,
	tx?: DatabaseTransaction,
): Promise<void> {
	await insertIgnoring(schema.metadataProviders, rows, tx);
}

export async function insertProviderRatingRows(rows: ProviderRatingRow[], tx?: DatabaseTransaction): Promise<void> {
	await insertIgnoring(schema.metadataRatings, rows, tx);
}

export async function insertCollectionRows(rows: CollectionRow[], tx?: DatabaseTransaction): Promise<void> {
	await insertIgnoring(schema.metadataCollections, rows, tx);
}

export async function insertPlaylistItemRows(
	rows: Array<PlaylistMembershipRow & { position: number }>,
	tx?: DatabaseTransaction,
): Promise<void> {
	await insertIgnoring(schema.playlistItems, rows, tx);
}

export async function insertUserRatingRows(rows: UserRatingRow[], tx?: DatabaseTransaction): Promise<void> {
	await insertIgnoring(schema.userRatings, rows, tx);
}

/**
 * Moves a profile link from source to target. Rows the target already holds are
 * deleted from the source (target wins); the rest are repointed in place.
 */
export async function moveProfileLinks({
	table,
	sourceId,
	targetId,
	duplicateProfileIds,
	transferProfileIds,
	tx,
}: {
	table: typeof schema.userRatings;
	sourceId: string;
	targetId: string;
	duplicateProfileIds: readonly string[];
	transferProfileIds: readonly string[];
	tx?: DatabaseTransaction | undefined;
}): Promise<void> {
	if (duplicateProfileIds.length > 0) {
		await forEachChunked([...duplicateProfileIds], (chunk) =>
			client(tx)
				.delete(table)
				.where(and(eq(table.metadataId, sourceId), inArray(table.profileId, chunk))),
		);
	}
	if (transferProfileIds.length > 0) {
		await forEachChunked([...transferProfileIds], (chunk) =>
			client(tx)
				.update(table)
				.set({ metadataId: targetId })
				.where(and(eq(table.metadataId, sourceId), inArray(table.profileId, chunk))),
		);
	}
}

/** Deletes the source titles after every dependent row has been repointed. */
export async function deleteMetadataRows(ids: readonly string[], tx?: DatabaseTransaction): Promise<void> {
	await mutateIdsChunked(schema.metadata, schema.metadata.id, ids, "delete", tx);
}

async function insertIgnoring<TTable extends SQLiteTable>(
	table: TTable,
	rows: ReadonlyArray<SQLiteInsertValue<TTable>>,
	tx?: DatabaseTransaction,
): Promise<void> {
	if (rows.length === 0) return;
	await forEachChunked([...rows], (chunk) => client(tx).insert(table).values(chunk).onConflictDoNothing());
}
