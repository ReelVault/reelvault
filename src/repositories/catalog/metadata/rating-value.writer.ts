import { sql } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { createDerivedColumnWriter } from "./derived-column.writer";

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

const writer = createDerivedColumnWriter({
	table: schema.metadata,
	column: schema.metadata.ratingValue,
	primaryKeyColumn: schema.metadata.id,
	set: { ratingValue: ratingValueExpression() },
	expression: ratingValueExpression(),
	driftExpression: driftExpression(),
});

/** Recomputes the stored summary after the rating rows of these titles changed. */
export const refreshRatingValue = writer.refresh;

/**
 * Idempotent fill for databases created before the column existed. The `LIMIT 1`
 * probe keeps later boots from issuing a write statement when every stored value
 * agrees with its rating rows; the repair is unchanged when one does not.
 */
export const backfillRatingValue = writer.backfill;

/** Titles whose stored value disagrees with their live rating rows, for `db:check`. */
export const findRatingValueDrift = writer.findDrift;
