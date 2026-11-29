import { and, eq, exists, getTableName, inArray, isNull, sql } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { forEachChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";

/** Correlated subquery that derives the stamp from the media-file graph. */
function presenceStampExpression() {
	return sql`(SELECT MAX(${schema.mediaFiles.createdAt}) FROM ${schema.mediaFiles} WHERE ${schema.mediaFiles.metadataId} = ${schema.metadata.id})`;
}

/**
 * Full recompute statement for bare `bun:sqlite` connections, which cannot use
 * the Drizzle expression above (the offline catalog rebuild writes through one).
 * Identifiers are taken from `schema` so a rename fails at compile time.
 */
export const RECOMPUTE_PRESENCE_STAMP_SQL =
	`UPDATE ${getTableName(schema.metadata)} SET ${schema.metadata.latestMediaCreatedAt.name} = ` +
	`(SELECT MAX(${schema.mediaFiles.createdAt.name}) FROM ${getTableName(schema.mediaFiles)} ` +
	`WHERE ${getTableName(schema.mediaFiles)}.${schema.mediaFiles.metadataId.name} = ${getTableName(schema.metadata)}.${schema.metadata.id.name})`;

/**
 * Keeps `metadata.latest_media_created_at` in step with the media-file graph.
 * The column is the cheap replacement for the `EXISTS (SELECT … media_files)`
 * probe every catalog list ran per metadata row and for the correlated `MAX`
 * recently-added rank.
 */
export async function markLatestMediaCreatedAt(metadataId: string, createdAt: Date, tx?: DatabaseTransaction): Promise<void> {
	const client = databaseFactory.getClient({ tx });
	const seconds = Math.floor(createdAt.getTime() / 1_000);

	await client
		.update(schema.metadata)
		.set({
			latestMediaCreatedAt: sql`CASE WHEN ${schema.metadata.latestMediaCreatedAt} IS NULL OR ${schema.metadata.latestMediaCreatedAt} < ${seconds} THEN ${seconds} ELSE ${schema.metadata.latestMediaCreatedAt} END`,
		})
		.where(eq(schema.metadata.id, metadataId));
}

/** Recomputes the stored latest timestamp after media files were removed or repointed. */
export async function refreshLatestMediaCreatedAt(metadataIds: readonly string[], tx?: DatabaseTransaction): Promise<void> {
	const ids = [...new Set(metadataIds)];
	if (ids.length === 0) return;

	const client = databaseFactory.getClient({ tx });
	await forEachChunked(ids, async (chunk) => {
		await client.update(schema.metadata).set({ latestMediaCreatedAt: presenceStampExpression() }).where(inArray(schema.metadata.id, chunk));
	});
}

/** The titles that need a stamp: NULL in the index, with a file to derive it from. */
function missingPresenceStamp(client: DatabaseTransaction) {
	return and(
		isNull(schema.metadata.latestMediaCreatedAt),
		exists(client.select({ one: sql`1` }).from(schema.mediaFiles).where(eq(schema.mediaFiles.metadataId, schema.metadata.id))),
	);
}

/**
 * Idempotent fill for databases created before the column existed. The indexed
 * `LIMIT 1` probe keeps later boots from issuing a write statement when no
 * title needs a stamp; the repair is unchanged when one does.
 */
export async function backfillLatestMediaCreatedAt(tx?: DatabaseTransaction): Promise<void> {
	const client = databaseFactory.getClient({ tx });
	const missing = missingPresenceStamp(client);

	const [drift] = await client.select({ one: sql`1` }).from(schema.metadata).where(missing).limit(1);
	if (!drift) return;

	await client.update(schema.metadata).set({ latestMediaCreatedAt: presenceStampExpression() }).where(missing);
}
