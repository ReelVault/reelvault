import { inArray, sql } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { forEachChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";

/**
 * Canonical rating: the rating row with the most votes wins, so a widely voted
 * source outranks an obscure one. Rows without votes still count as fallback.
 * Ties are broken by source ascending, raw value descending and max value
 * ascending, so the winner never depends on insertion order. The value is
 * normalized to 0–10 and rounded to two decimals; NULL means no usable row.
 *
 * This is the single definition used by the live writers, the boot backfill and
 * the drift check — keeping them on one expression is what makes `db:check`
 * meaningful.
 */
function ratingValueExpression() {
	return sql`(SELECT ROUND(${schema.metadataRatings.value} / ${schema.metadataRatings.maxValue} * 10, 2)
		FROM ${schema.metadataRatings}
		WHERE ${schema.metadataRatings.metadataId} = ${schema.metadata.id}
			AND ${schema.metadataRatings.maxValue} > 0
		ORDER BY ${schema.metadataRatings.votes} DESC, ${schema.metadataRatings.source} ASC,
			${schema.metadataRatings.value} DESC, ${schema.metadataRatings.maxValue} ASC
		LIMIT 1)`;
}

/** NULL-safe disagreement: SQLite's `IS NOT` compares NULLs as equal values. */
function driftExpression() {
	return sql`${schema.metadata.ratingValue} IS NOT (${ratingValueExpression()})`;
}

/** Recomputes the stored summary after the rating rows of these titles changed. */
export async function refreshRatingValue(metadataIds: readonly string[], tx?: DatabaseTransaction): Promise<void> {
	const ids = [...new Set(metadataIds)];
	if (ids.length === 0) return;

	const client = databaseFactory.getClient({ tx });
	await forEachChunked(ids, async (chunk) => {
		await client.update(schema.metadata).set({ ratingValue: ratingValueExpression() }).where(inArray(schema.metadata.id, chunk));
	});
}

/**
 * Idempotent fill for databases created before the column existed. The `LIMIT 1`
 * probe keeps later boots from issuing a write statement when every stored value
 * agrees with its rating rows; the repair is unchanged when one does not.
 */
export async function backfillRatingValue(tx?: DatabaseTransaction): Promise<void> {
	const client = databaseFactory.getClient({ tx });
	const drift = driftExpression();

	const [row] = await client.select({ one: sql`1` }).from(schema.metadata).where(drift).limit(1);
	if (!row) return;

	await client.update(schema.metadata).set({ ratingValue: ratingValueExpression() }).where(drift);
}

/** Titles whose stored value disagrees with their live rating rows, for `db:check`. */
export async function findRatingValueDrift(limit = 20): Promise<{ count: number; ids: string[] }> {
	const client = databaseFactory.getClient();
	const mismatch = driftExpression();
	const [[countRow], rows] = await Promise.all([
		client.select({ count: sql<number>`count(*)` }).from(schema.metadata).where(mismatch),
		client.select({ id: schema.metadata.id }).from(schema.metadata).where(mismatch).orderBy(schema.metadata.id).limit(limit),
	]);

	return { count: countRow?.count ?? 0, ids: rows.map((row) => row.id) };
}
