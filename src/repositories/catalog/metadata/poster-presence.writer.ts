import { ne, sql } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { createDerivedColumnWriter } from "./derived-column.writer";

/** Correlated subquery that derives the flag from the poster rows of the join table. */
function posterExpression() {
	return sql`EXISTS(SELECT 1 FROM ${schema.metadataImages} WHERE ${schema.metadataImages.metadataId} = ${schema.metadata.id} AND ${schema.metadataImages.imageType} = 'poster')`;
}

const writer = createDerivedColumnWriter({
	table: schema.metadata,
	column: schema.metadata.hasPoster,
	primaryKeyColumn: schema.metadata.id,
	set: { hasPoster: posterExpression() },
	expression: posterExpression(),
	driftExpression: ne(schema.metadata.hasPoster, posterExpression()),
});

/** Recomputes the stored flag after the images of these titles changed. */
export const refreshHasPoster = writer.refresh;

/**
 * Idempotent fill for databases created before the column existed. The `LIMIT 1`
 * probe keeps later boots from issuing a write statement when every flag agrees
 * with its poster rows; the repair is unchanged when one does not.
 */
export const backfillHasPoster = writer.backfill;

/** Titles whose stored flag disagrees with the live poster rows, for `db:check`. */
export const findHasPosterDrift = writer.findDrift;
