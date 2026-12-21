import { sql } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { createDerivedColumnWriter } from "./derived-column.writer";

/**
 * Prominence of the title's first-billed cast member. The existing castOrder
 * sort maps an unranked (`-1`) minimum to the `9999` sentinel, and a title with
 * no cast also takes the sentinel so the column stays NOT NULL.
 */
function castOrderExpression() {
	return sql`COALESCE(
		(SELECT CASE WHEN MIN(${schema.metadataCast.sortOrder}) < 0 THEN 9999 ELSE MIN(${schema.metadataCast.sortOrder}) END
			FROM ${schema.metadataCast}
			WHERE ${schema.metadataCast.metadataId} = ${schema.metadata.id}),
		9999
	)`;
}

/** NULL-safe disagreement; the column is NOT NULL, so a plain IS NOT is exact. */
function driftExpression() {
	return sql`${schema.metadata.castOrder} IS NOT (${castOrderExpression()})`;
}

const writer = createDerivedColumnWriter({
	table: schema.metadata,
	column: schema.metadata.castOrder,
	primaryKeyColumn: schema.metadata.id,
	set: { castOrder: castOrderExpression() },
	expression: castOrderExpression(),
	driftExpression: driftExpression(),
});

/** Recomputes the stored order after the cast rows of these titles changed. */
export const refreshCastOrder = writer.refresh;

/**
 * Idempotent fill for databases created before the column existed. The `LIMIT 1`
 * probe keeps later boots from issuing a write statement when every stored
 * order agrees with the cast rows; the repair is unchanged when one does not.
 */
export const backfillCastOrder = writer.backfill;

/** Titles whose stored cast order disagrees with their cast rows, for `db:check`. */
export const findCastOrderDrift = writer.findDrift;
