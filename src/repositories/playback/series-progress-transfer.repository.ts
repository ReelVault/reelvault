import { and, eq, inArray } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";

export interface TransferProgressRow {
	id: string;
	mediaFileId: string;
	position: number;
	duration: number;
	completed: boolean;
	audioStreamIndex: number | null;
	subtitleId: string | null;
	dismissedAt: Date | null;
	createdAt: Date;
	updatedAt: Date;
}

export interface TransferHistoryRow {
	id: string;
	mediaFileId: string;
	durationWatched: number | null;
	isFullWatch: boolean;
	watchedAt: Date;
}

export interface NewProgressRow {
	mediaFileId: string;
	position: number;
	duration: number;
	completed: boolean;
	audioStreamIndex: number | null;
	subtitleId: string | null;
}

export interface NewHistoryRow {
	mediaFileId: string;
	durationWatched: number | null;
	isFullWatch: boolean;
	watchedAt: Date;
}

export async function findSeries(metadataId: string, tx?: DatabaseTransaction) {
	const [row] = await databaseFactory
		.getClient({ tx })
		.select({ id: schema.metadata.id, type: schema.metadata.type })
		.from(schema.metadata)
		.where(eq(schema.metadata.id, metadataId))
		.limit(1);

	return row;
}

export async function findSeriesMediaFileIds(metadataId: string, tx?: DatabaseTransaction): Promise<string[]> {
	const rows = await databaseFactory
		.getClient({ tx })
		.select({ id: schema.mediaFiles.id })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.metadataId, metadataId));

	return rows.map((row) => row.id);
}

export async function findProgressRows(
	profileId: string,
	mediaFileIds: readonly string[],
	tx?: DatabaseTransaction,
): Promise<TransferProgressRow[]> {
	if (mediaFileIds.length === 0) return [];

	return await mapChunked([...mediaFileIds], (chunk) =>
		databaseFactory
			.getClient({ tx })
			.select({
				id: schema.playbackProgress.id,
				mediaFileId: schema.playbackProgress.mediaFileId,
				position: schema.playbackProgress.position,
				duration: schema.playbackProgress.duration,
				completed: schema.playbackProgress.completed,
				audioStreamIndex: schema.playbackProgress.audioStreamIndex,
				subtitleId: schema.playbackProgress.subtitleId,
				dismissedAt: schema.playbackProgress.dismissedAt,
				createdAt: schema.playbackProgress.createdAt,
				updatedAt: schema.playbackProgress.updatedAt,
			})
			.from(schema.playbackProgress)
			.where(and(eq(schema.playbackProgress.profileId, profileId), inArray(schema.playbackProgress.mediaFileId, chunk))),
	);
}

export async function findHistoryRows(
	profileId: string,
	mediaFileIds: readonly string[],
	tx?: DatabaseTransaction,
): Promise<TransferHistoryRow[]> {
	if (mediaFileIds.length === 0) return [];

	return await mapChunked([...mediaFileIds], (chunk) =>
		databaseFactory
			.getClient({ tx })
			.select({
				id: schema.watchedHistory.id,
				mediaFileId: schema.watchedHistory.mediaFileId,
				durationWatched: schema.watchedHistory.durationWatched,
				isFullWatch: schema.watchedHistory.isFullWatch,
				watchedAt: schema.watchedHistory.watchedAt,
			})
			.from(schema.watchedHistory)
			.where(and(eq(schema.watchedHistory.profileId, profileId), inArray(schema.watchedHistory.mediaFileId, chunk))),
	);
}

export async function insertProgressRows(
	profileId: string,
	rows: readonly NewProgressRow[],
	now: Date,
	tx?: DatabaseTransaction,
): Promise<void> {
	if (rows.length === 0) return;

	await databaseFactory
		.getClient({ tx })
		.insert(schema.playbackProgress)
		.values(
			rows.map((row) => ({
				id: Bun.randomUUIDv7(),
				profileId,
				mediaFileId: row.mediaFileId,
				position: row.position,
				duration: row.duration,
				completed: row.completed,
				audioStreamIndex: row.audioStreamIndex,
				subtitleId: row.subtitleId,
				createdAt: now,
				updatedAt: now,
			})),
		);
}

export async function updateProgressRows(
	rows: ReadonlyArray<{ id: string; values: NewProgressRow }>,
	now: Date,
	tx?: DatabaseTransaction,
): Promise<void> {
	const client = databaseFactory.getClient({ tx });
	for (const row of rows) {
		await client
			.update(schema.playbackProgress)
			.set({ ...row.values, updatedAt: now })
			.where(eq(schema.playbackProgress.id, row.id));
	}
}

export async function insertHistoryRows(
	profileId: string,
	rows: readonly NewHistoryRow[],
	now: Date,
	tx?: DatabaseTransaction,
): Promise<void> {
	if (rows.length === 0) return;

	await databaseFactory
		.getClient({ tx })
		.insert(schema.watchedHistory)
		.values(
			rows.map((row) => ({
				id: Bun.randomUUIDv7(),
				profileId,
				mediaFileId: row.mediaFileId,
				durationWatched: row.durationWatched,
				isFullWatch: row.isFullWatch,
				watchedAt: row.watchedAt,
				createdAt: now,
				updatedAt: now,
			})),
		);
}

export async function updateHistoryRows(
	rows: ReadonlyArray<{ id: string; values: NewHistoryRow }>,
	now: Date,
	tx?: DatabaseTransaction,
): Promise<void> {
	const client = databaseFactory.getClient({ tx });
	for (const row of rows) {
		await client
			.update(schema.watchedHistory)
			.set({ ...row.values, updatedAt: now })
			.where(eq(schema.watchedHistory.id, row.id));
	}
}

export async function deleteProgressRows(profileId: string, ids: readonly string[], tx?: DatabaseTransaction): Promise<void> {
	if (ids.length === 0) return;

	await databaseFactory
		.getClient({ tx })
		.delete(schema.playbackProgress)
		.where(and(eq(schema.playbackProgress.profileId, profileId), inArray(schema.playbackProgress.id, [...ids])));
}

export async function deleteHistoryRows(ids: readonly string[], tx?: DatabaseTransaction): Promise<void> {
	if (ids.length === 0) return;

	await databaseFactory
		.getClient({ tx })
		.delete(schema.watchedHistory)
		.where(inArray(schema.watchedHistory.id, [...ids]));
}
