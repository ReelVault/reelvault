import { inArray, ne, sql } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { forEachChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";

/** Correlated subquery that derives the flag from the poster rows of the join table. */
function posterExpression() {
	return sql`EXISTS(SELECT 1 FROM ${schema.metadataImages} WHERE ${schema.metadataImages.metadataId} = ${schema.metadata.id} AND ${schema.metadataImages.imageType} = 'poster')`;
}

/** Recomputes the stored flag after the images of these titles changed. */
export async function refreshHasPoster(metadataIds: readonly string[], tx?: DatabaseTransaction): Promise<void> {
	const ids = [...new Set(metadataIds)];
	if (ids.length === 0) return;

	const client = databaseFactory.getClient({ tx });
	await forEachChunked(ids, async (chunk) => {
		await client.update(schema.metadata).set({ hasPoster: posterExpression() }).where(inArray(schema.metadata.id, chunk));
	});
}

/**
 * Idempotent fill for databases created before the column existed. The `LIMIT 1`
 * probe keeps later boots from issuing a write statement when every flag agrees
 * with its poster rows; the repair is unchanged when one does not.
 */
export async function backfillHasPoster(tx?: DatabaseTransaction): Promise<void> {
	const client = databaseFactory.getClient({ tx });
	const drift = ne(schema.metadata.hasPoster, posterExpression());

	const [row] = await client.select({ one: sql`1` }).from(schema.metadata).where(drift).limit(1);
	if (!row) return;

	await client.update(schema.metadata).set({ hasPoster: posterExpression() }).where(drift);
}

/** Titles whose stored flag disagrees with the live poster rows, for `db:check`. */
export async function findHasPosterDrift(limit = 20): Promise<{ count: number; ids: string[] }> {
	const client = databaseFactory.getClient();
	const mismatch = ne(schema.metadata.hasPoster, posterExpression());
	const [[countRow], rows] = await Promise.all([
		client.select({ count: sql<number>`count(*)` }).from(schema.metadata).where(mismatch),
		client.select({ id: schema.metadata.id }).from(schema.metadata).where(mismatch).orderBy(schema.metadata.id).limit(limit),
	]);

	return { count: countRow?.count ?? 0, ids: rows.map((row) => row.id) };
}
