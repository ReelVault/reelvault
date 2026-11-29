import { and, eq, inArray, sql } from "drizzle-orm";
import type { SQLiteInsertValue, SQLiteTable } from "drizzle-orm/sqlite-core";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { forEachChunked, mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";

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

export interface UserRatingRow extends ProfileMetadataRow {
	rating: number;
	ratingValue: number | null;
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

export async function findMetadataByIds(ids: readonly string[], tx?: DatabaseTransaction): Promise<MetadataSummary[]> {
	return await mapChunked([...ids], (chunk) =>
		client(tx)
			.select({
				id: schema.metadata.id,
				title: schema.metadata.title,
				type: schema.metadata.type,
				releaseDate: schema.metadata.releaseDate,
				stableKey: schema.metadata.stableKey,
				primaryProviderId: schema.metadata.primaryProviderId,
			})
			.from(schema.metadata)
			.where(inArray(schema.metadata.id, chunk)),
	);
}

export async function findMetadataByIdentities(identities: readonly MetadataIdentity[], tx?: DatabaseTransaction): Promise<Set<string>> {
	if (identities.length === 0) return new Set();

	const keys = new Set(identities.map((item) => `${item.title}\u0000${item.type}\u0000${item.releaseDate}`));
	const titles = [...new Set(identities.map((item) => item.title))];
	const rows = await mapChunked(titles, (chunk) =>
		client(tx)
			.select({ title: schema.metadata.title, type: schema.metadata.type, releaseDate: schema.metadata.releaseDate })
			.from(schema.metadata)
			.where(inArray(schema.metadata.title, chunk)),
	);
	const found = new Set<string>();
	for (const row of rows) found.add(`${row.title}\u0000${row.type}\u0000${row.releaseDate}`);
	return new Set([...keys].filter((key) => found.has(key)));
}

export async function findMediaFilesByMetadata(ids: readonly string[], tx?: DatabaseTransaction): Promise<MergeMediaFile[]> {
	return await mapChunked([...ids], (chunk) =>
		client(tx)
			.select({
				id: schema.mediaFiles.id,
				metadataId: schema.mediaFiles.metadataId,
				libraryId: schema.mediaFiles.libraryId,
				filePath: schema.mediaFiles.filePath,
				fileName: schema.mediaFiles.fileName,
				movieId: schema.mediaFiles.movieId,
				episodeId: schema.mediaFiles.episodeId,
				updatedAt: schema.mediaFiles.updatedAt,
			})
			.from(schema.mediaFiles)
			.where(inArray(schema.mediaFiles.metadataId, chunk)),
	);
}

export async function findSeasonsByMetadata(ids: readonly string[], tx?: DatabaseTransaction): Promise<MergeSeason[]> {
	return await mapChunked([...ids], (chunk) =>
		client(tx)
			.select({
				id: schema.seasons.id,
				metadataId: schema.seasons.metadataId,
				seasonNumber: schema.seasons.seasonNumber,
				stableKey: schema.seasons.stableKey,
				name: schema.seasons.name,
				airDate: schema.seasons.airDate,
			})
			.from(schema.seasons)
			.where(inArray(schema.seasons.metadataId, chunk)),
	);
}

export async function findEpisodesBySeasons(ids: readonly string[], tx?: DatabaseTransaction): Promise<MergeEpisode[]> {
	return await mapChunked([...ids], (chunk) =>
		client(tx)
			.select({
				id: schema.episodes.id,
				seasonId: schema.episodes.seasonId,
				episodeType: schema.episodes.episodeType,
				episodeNumber: schema.episodes.episodeNumber,
				stableKey: schema.episodes.stableKey,
				title: schema.episodes.title,
				airDate: schema.episodes.airDate,
			})
			.from(schema.episodes)
			.where(inArray(schema.episodes.seasonId, chunk)),
	);
}

export async function findMoviesByMetadata(ids: readonly string[], tx?: DatabaseTransaction): Promise<MergeMovie[]> {
	return await mapChunked([...ids], (chunk) =>
		client(tx)
			.select({ id: schema.movies.id, metadataId: schema.movies.metadataId })
			.from(schema.movies)
			.where(inArray(schema.movies.metadataId, chunk)),
	);
}

export async function findExternalIdsByMetadata(ids: readonly string[], tx?: DatabaseTransaction): Promise<ExternalIdRow[]> {
	return await mapChunked([...ids], (chunk) =>
		client(tx)
			.select({
				metadataId: schema.metadataExternalIds.metadataId,
				identifierType: schema.metadataExternalIds.identifierType,
				identifier: schema.metadataExternalIds.identifier,
			})
			.from(schema.metadataExternalIds)
			.where(inArray(schema.metadataExternalIds.metadataId, chunk)),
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
		client(tx)
			.select({
				metadataId: schema.metadataCollections.metadataId,
				collectionId: schema.metadataCollections.collectionId,
				sortOrder: schema.metadataCollections.sortOrder,
			})
			.from(schema.metadataCollections)
			.where(inArray(schema.metadataCollections.metadataId, chunk)),
	);
}

export async function findProviderRatingsByMetadata(ids: readonly string[], tx?: DatabaseTransaction): Promise<ProviderRatingRow[]> {
	return await mapChunked([...ids], (chunk) =>
		client(tx)
			.select({
				metadataId: sql<string>`${schema.metadataRatings.metadataId}`,
				source: schema.metadataRatings.source,
				label: schema.metadataRatings.label,
				value: schema.metadataRatings.value,
				votes: schema.metadataRatings.votes,
				maxValue: schema.metadataRatings.maxValue,
				url: schema.metadataRatings.url,
			})
			.from(schema.metadataRatings)
			.where(inArray(schema.metadataRatings.metadataId, chunk)),
	);
}

export async function findWatchlistByMetadata(ids: readonly string[], tx?: DatabaseTransaction): Promise<ProfileMetadataRow[]> {
	return await mapChunked([...ids], (chunk) =>
		client(tx)
			.select({ metadataId: schema.watchlist.metadataId, profileId: schema.watchlist.profileId })
			.from(schema.watchlist)
			.where(inArray(schema.watchlist.metadataId, chunk)),
	);
}

export async function findUserRatingsByMetadata(ids: readonly string[], tx?: DatabaseTransaction): Promise<UserRatingRow[]> {
	return await mapChunked([...ids], (chunk) =>
		client(tx)
			.select({
				metadataId: schema.userRatings.metadataId,
				profileId: schema.userRatings.profileId,
				rating: schema.userRatings.rating,
				ratingValue: schema.userRatings.ratingValue,
			})
			.from(schema.userRatings)
			.where(inArray(schema.userRatings.metadataId, chunk)),
	);
}

export async function countProgressByMediaFiles(ids: readonly string[], tx?: DatabaseTransaction): Promise<Map<string, number>> {
	const counts = new Map<string, number>();
	const rows = await mapChunked([...ids], (chunk) =>
		client(tx)
			.select({ mediaFileId: schema.playbackProgress.mediaFileId, count: sql<number>`count(*)` })
			.from(schema.playbackProgress)
			.where(inArray(schema.playbackProgress.mediaFileId, chunk))
			.groupBy(schema.playbackProgress.mediaFileId),
	);
	for (const row of rows) counts.set(row.mediaFileId, row.count);
	return counts;
}

export async function countHistoryByMediaFiles(ids: readonly string[], tx?: DatabaseTransaction): Promise<Map<string, number>> {
	const counts = new Map<string, number>();
	const rows = await mapChunked([...ids], (chunk) =>
		client(tx)
			.select({ mediaFileId: schema.watchedHistory.mediaFileId, count: sql<number>`count(*)` })
			.from(schema.watchedHistory)
			.where(inArray(schema.watchedHistory.mediaFileId, chunk))
			.groupBy(schema.watchedHistory.mediaFileId),
	);
	for (const row of rows) counts.set(row.mediaFileId, row.count);
	return counts;
}

export async function findLibrariesByIds(ids: readonly string[], tx?: DatabaseTransaction): Promise<LibrarySummary[]> {
	return await mapChunked([...ids], (chunk) =>
		client(tx)
			.select({ id: schema.libraries.id, name: schema.libraries.name })
			.from(schema.libraries)
			.where(inArray(schema.libraries.id, chunk)),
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
	if (ids.length === 0) return;
	await forEachChunked([...ids], (chunk) => client(tx).update(schema.mediaFiles).set(values).where(inArray(schema.mediaFiles.id, chunk)));
}

export async function updateMediaFilesByEpisodeIds(
	sourceEpisodeIds: readonly string[],
	targetEpisodeId: string,
	targetMetadataId: string,
	tx?: DatabaseTransaction,
): Promise<void> {
	if (sourceEpisodeIds.length === 0) return;
	await forEachChunked([...sourceEpisodeIds], (chunk) =>
		client(tx)
			.update(schema.mediaFiles)
			.set({ metadataId: targetMetadataId, episodeId: targetEpisodeId })
			.where(inArray(schema.mediaFiles.episodeId, chunk)),
	);
}

export async function updateSeasonMetadataIds(ids: readonly string[], metadataId: string, tx?: DatabaseTransaction): Promise<void> {
	if (ids.length === 0) return;
	await forEachChunked([...ids], (chunk) => client(tx).update(schema.seasons).set({ metadataId }).where(inArray(schema.seasons.id, chunk)));
}

export async function updateEpisodeSeasonIds(ids: readonly string[], seasonId: string, tx?: DatabaseTransaction): Promise<void> {
	if (ids.length === 0) return;
	await forEachChunked([...ids], (chunk) => client(tx).update(schema.episodes).set({ seasonId }).where(inArray(schema.episodes.id, chunk)));
}

export async function deleteEpisodeRows(ids: readonly string[], tx?: DatabaseTransaction): Promise<void> {
	if (ids.length === 0) return;
	await forEachChunked([...ids], (chunk) => client(tx).delete(schema.episodes).where(inArray(schema.episodes.id, chunk)));
}

export async function deleteSeasonRows(ids: readonly string[], tx?: DatabaseTransaction): Promise<void> {
	if (ids.length === 0) return;
	await forEachChunked([...ids], (chunk) => client(tx).delete(schema.seasons).where(inArray(schema.seasons.id, chunk)));
}

export async function deleteMovieRows(ids: readonly string[], tx?: DatabaseTransaction): Promise<void> {
	if (ids.length === 0) return;
	await forEachChunked([...ids], (chunk) => client(tx).delete(schema.movies).where(inArray(schema.movies.id, chunk)));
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

export async function insertWatchlistRows(rows: ProfileMetadataRow[], tx?: DatabaseTransaction): Promise<void> {
	await insertIgnoring(schema.watchlist, rows, tx);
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
	table: typeof schema.watchlist | typeof schema.userRatings;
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
	await forEachChunked([...ids], (chunk) => client(tx).delete(schema.metadata).where(inArray(schema.metadata.id, chunk)));
}

async function insertIgnoring<TTable extends SQLiteTable>(
	table: TTable,
	rows: ReadonlyArray<SQLiteInsertValue<TTable>>,
	tx?: DatabaseTransaction,
): Promise<void> {
	if (rows.length === 0) return;
	await forEachChunked([...rows], (chunk) => client(tx).insert(table).values(chunk).onConflictDoNothing());
}
