import { getTableName, sql } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { createDerivedColumnWriter } from "./derived-column.writer";

/** Longest linked file, matching the runtime filter's "any linked file" rule. */
function runtimeSecondsExpression() {
	return sql`(SELECT MAX(${schema.mediaFiles.duration}) FROM ${schema.mediaFiles} WHERE ${schema.mediaFiles.metadataId} = ${schema.metadata.id})`;
}

/** NULL-safe disagreement: SQLite's `IS NOT` compares NULLs as equal values. */
function driftExpression() {
	return sql`${schema.metadata.runtimeSeconds} IS NOT (${runtimeSecondsExpression()})`;
}

/**
 * Full recompute statement for bare `bun:sqlite` connections, which cannot use
 * the Drizzle expression above (the offline catalog rebuild writes through one).
 * Identifiers are taken from `schema` so a rename fails at compile time.
 */
export const RECOMPUTE_RUNTIME_SECONDS_SQL =
	`UPDATE ${getTableName(schema.metadata)} SET ${schema.metadata.runtimeSeconds.name} = ` +
	`(SELECT MAX(${schema.mediaFiles.duration.name}) FROM ${getTableName(schema.mediaFiles)} ` +
	`WHERE ${getTableName(schema.mediaFiles)}.${schema.mediaFiles.metadataId.name} = ${getTableName(schema.metadata)}.${schema.metadata.id.name})`;

const writer = createDerivedColumnWriter({
	table: schema.metadata,
	column: schema.metadata.runtimeSeconds,
	primaryKeyColumn: schema.metadata.id,
	set: { runtimeSeconds: runtimeSecondsExpression() },
	expression: runtimeSecondsExpression(),
	driftExpression: driftExpression(),
	rawExpression: RECOMPUTE_RUNTIME_SECONDS_SQL,
});

/** Recomputes the stored runtime after files were linked, re-pointed, re-probed or removed. */
export const refreshRuntimeSeconds = writer.refresh;

/**
 * Idempotent fill for databases created before the column existed. The `LIMIT 1`
 * probe keeps later boots from issuing a write statement when every runtime
 * agrees with the linked files; the repair is unchanged when one does not.
 */
export const backfillRuntimeSeconds = writer.backfill;

/** Titles whose stored runtime disagrees with their linked files, for `db:check`. */
export const findRuntimeSecondsDrift = writer.findDrift;
