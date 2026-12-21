import { sql } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { createDerivedColumnWriter } from "@/repositories/catalog/metadata/derived-column.writer";

/**
 * Sort key for `resolution`: the height of the file's default video stream,
 * falling back to the lowest stream index, then to 0 for files without a
 * video stream (`COALESCE` keeps those at the same end of both pages).
 * This is the single definition the live writers, the boot backfill and the
 * drift check share; the stored column replaces evaluating it per row.
 */
function defaultVideoHeightExpression() {
	return sql`(SELECT COALESCE((
		SELECT ${schema.mediaFileVideoStreams.height}
		FROM ${schema.mediaFileVideoStreams}
		WHERE ${schema.mediaFileVideoStreams.mediaFileId} = ${schema.mediaFiles.id}
		ORDER BY ${schema.mediaFileVideoStreams.isDefault} DESC, ${schema.mediaFileVideoStreams.index}
		LIMIT 1
	), 0))`;
}

/** NULL-safe disagreement; the column is NOT NULL, so a plain IS NOT is exact. */
function driftExpression() {
	return sql`${schema.mediaFiles.defaultVideoHeight} IS NOT (${defaultVideoHeightExpression()})`;
}

const writer = createDerivedColumnWriter({
	table: schema.mediaFiles,
	column: schema.mediaFiles.defaultVideoHeight,
	primaryKeyColumn: schema.mediaFiles.id,
	set: { defaultVideoHeight: defaultVideoHeightExpression() },
	expression: defaultVideoHeightExpression(),
	driftExpression: driftExpression(),
});

/** Recomputes the stored height after the video streams of these files changed. */
export const refreshDefaultVideoHeight = writer.refresh;

/**
 * Idempotent fill for databases created before the column existed. The `LIMIT 1`
 * probe keeps later boots from issuing a write statement when every stored
 * height agrees with its streams; the repair is unchanged when one does not.
 */
export const backfillDefaultVideoHeight = writer.backfill;

/** Files whose stored height disagrees with their video streams, for `db:check`. */
export const findDefaultVideoHeightDrift = writer.findDrift;
