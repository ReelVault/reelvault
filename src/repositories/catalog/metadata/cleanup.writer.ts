import { and, asc, eq, gt, inArray, notExists, sql } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { forEachChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { findMediaCleanupData } from "@/integrations/drizzle-orm/utils/media-cleanup.reader";
import { removeMediaFileRows } from "@/repositories/media/media-files/writes.writer";
import { pruneContinueWatchingPins } from "@/repositories/users/profiles/continue-watching-pins.writer";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";

import { applyMetadataStats, type MetadataStatsRow, readMetadataStatsRow, readMetadataStatsRows } from "./metadata-stats.repository";
import { metadataTable } from "./metadata-tables.utils";

export async function deleteAndGetCleanup(metadataId: string) {
	const { cleanup, affectedProfileIds } = await databaseFactory.transaction(async (tx) => {
		const cleanupData = await findMediaFileCleanupData(metadataId, tx);
		await deleteWithMediaFiles({ metadataId, tx });
		const prunedProfileIds = await pruneContinueWatchingPins({ metadataIds: [metadataId], tx });

		return { cleanup: cleanupData, affectedProfileIds: prunedProfileIds };
	});
	for (const profileId of affectedProfileIds) profilePreferencesRepository.invalidateProfile(profileId);

	return cleanup;
}

/** Orphan metadata ids (no linked media files), ascending by id, keyset-paged via `afterId`. */
export async function findOrphanIds(limit?: number, afterId?: string, tx?: DatabaseTransaction): Promise<string[]> {
	const client = databaseFactory.getClient({ tx });
	const conditions = [
		notExists(
			client
				.select({ one: sql`1` })
				.from(schema.mediaFiles)
				.where(eq(schema.mediaFiles.metadataId, schema.metadata.id)),
		),
		...(afterId ? [gt(schema.metadata.id, afterId)] : []),
	];
	const query = client
		.select({ id: schema.metadata.id })
		.from(schema.metadata)
		.where(and(...conditions))
		.orderBy(asc(schema.metadata.id));
	let rows: Array<{ id: string }>;
	if (limit === undefined) {
		rows = await query;
	} else {
		rows = await query.limit(limit);
	}

	return rows.map((r) => r.id);
}

/** Orphan count — the progress denominator for a queued purge sweep. */
export async function countOrphans(): Promise<number> {
	const client = databaseFactory.getClient();
	const [row] = await client
		.select({ count: sql<number>`count(*)`.mapWith(Number) })
		.from(schema.metadata)
		.where(
			notExists(
				client
					.select({ one: sql`1` })
					.from(schema.mediaFiles)
					.where(eq(schema.mediaFiles.metadataId, schema.metadata.id)),
			),
		);

	return row?.count ?? 0;
}

/**
 * Deletes the still-orphaned ids in one transaction of its own and drops the affected
 * profiles' preference caches only after that transaction committed. Never joins a
 * caller's transaction: a pre-commit cache drop would be refilled with the old pins.
 */
export async function deleteOrphansByIds(orphanIds: string[]): Promise<number> {
	if (orphanIds.length === 0) return 0;

	const { deletedCount, affectedProfileIds } = await databaseFactory.transaction(async (targetTx) => {
		const client = databaseFactory.getClient({ tx: targetTx });
		let count = 0;
		const deletedIds: string[] = [];
		await forEachChunked(orphanIds, async (idChunk) => {
			// Re-check orphan status at delete time: a media file attached since
			// the page was fetched would make the FK abort the whole purge.
			// `.returning()` counts actual deletions — `changes` also counts
			// FTS trigger rows on this table.
			const statsBefore = await readMetadataStatsRows(idChunk, targetTx);
			const deletedRows = await client
				.delete(schema.metadata)
				.where(
					and(
						inArray(schema.metadata.id, idChunk),
						notExists(
							client
								.select({ one: sql`1` })
								.from(schema.mediaFiles)
								.where(eq(schema.mediaFiles.metadataId, schema.metadata.id)),
						),
					),
				)
				.returning({ id: schema.metadata.id });
			count += deletedRows.length;

			const removed: MetadataStatsRow[] = [];
			for (const row of deletedRows) {
				deletedIds.push(row.id);
				const stats = statsBefore.get(row.id);
				if (stats) removed.push(stats);
			}
			await applyMetadataStats(removed, -1, targetTx);
		});

		const prunedProfileIds = await pruneContinueWatchingPins({ metadataIds: deletedIds, tx: targetTx });

		return { deletedCount: count, affectedProfileIds: prunedProfileIds };
	});
	for (const profileId of affectedProfileIds) profilePreferencesRepository.invalidateProfile(profileId);

	return deletedCount;
}

export async function findMediaFileCleanupData(metadataId: string, tx?: DatabaseTransaction) {
	return await findMediaCleanupData({ where: eq(schema.mediaFiles.metadataId, metadataId), tx });
}

export async function deleteWithMediaFiles({ metadataId, tx }: { metadataId: string; tx: DatabaseTransaction }) {
	const before = await readMetadataStatsRow(metadataId, tx);
	await removeMediaFileRows(eq(schema.mediaFiles.metadataId, metadataId), tx);
	await metadataTable.delete({ primaryId: metadataId, tx });
	if (before) await applyMetadataStats([before], -1, tx);
}
