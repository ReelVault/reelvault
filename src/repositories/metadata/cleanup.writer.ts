import { and, asc, eq, gt, inArray, notExists, sql } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { forEachChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { runInTransaction } from "@/integrations/drizzle-orm/query/transaction.utils";
import { findMediaCleanupData } from "@/integrations/drizzle-orm/utils/media-cleanup.reader";
import { removeMediaFileRows } from "@/repositories/media-files/writes.writer";
import {
	applyMetadataStats,
	type MetadataStatsRow,
	readMetadataStatsRow,
	readMetadataStatsRows,
} from "@/repositories/metadata-stats.repository";

import { metadataTable } from "./shared.utils";

export async function deleteAndGetCleanup(metadataId: string) {
	return await databaseFactory.transaction(async (tx) => {
		const cleanup = await findMediaFileCleanupData(metadataId, tx);
		await deleteWithMediaFiles({ metadataId, tx });

		return cleanup;
	});
}

/** Orphan metadata ids (no linked media files), ascending by id, keyset-paged via `afterId`. */
export async function findOrphanIds(limit?: number, afterId?: string, tx?: DatabaseTransaction): Promise<string[]> {
	const client = databaseFactory.getClient({ tx });
	const conditions = [
		notExists(client.select({ one: sql`1` }).from(schema.mediaFiles).where(eq(schema.mediaFiles.metadataId, schema.metadata.id))),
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
		.where(notExists(client.select({ one: sql`1` }).from(schema.mediaFiles).where(eq(schema.mediaFiles.metadataId, schema.metadata.id))));

	return row?.count ?? 0;
}

export async function deleteOrphansByIds(orphanIds: string[], tx?: DatabaseTransaction): Promise<number> {
	if (orphanIds.length === 0) return 0;

	return await runInTransaction(tx, async (targetTx) => {
		const client = databaseFactory.getClient({ tx: targetTx });
		let deletedCount = 0;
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
						notExists(client.select({ one: sql`1` }).from(schema.mediaFiles).where(eq(schema.mediaFiles.metadataId, schema.metadata.id))),
					),
				)
				.returning({ id: schema.metadata.id });
			deletedCount += deletedRows.length;

			const removed: MetadataStatsRow[] = [];
			for (const row of deletedRows) {
				const stats = statsBefore.get(row.id);
				if (stats) removed.push(stats);
			}
			await applyMetadataStats(removed, -1, targetTx);
		});

		return deletedCount;
	});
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
