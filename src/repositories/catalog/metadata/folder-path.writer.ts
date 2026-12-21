import { eq, sql } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";

import { createDerivedColumnWriter } from "./derived-column.writer";

/**
 * Smallest library root path among the title's media files. Mirrors the
 * `foldersFirst` order term exactly: a title in several libraries takes the
 * min path, and a title whose libraries have no path derives NULL.
 */
function folderPathExpression() {
	return sql`(SELECT MIN(${schema.libraryPaths.path}) FROM ${schema.mediaFiles}
		INNER JOIN ${schema.libraryPaths} ON ${schema.libraryPaths.libraryId} = ${schema.mediaFiles.libraryId}
		WHERE ${schema.mediaFiles.metadataId} = ${schema.metadata.id})`;
}

/** NULL-safe disagreement: SQLite's `IS NOT` compares NULLs as equal values. */
function driftExpression() {
	return sql`${schema.metadata.folderPath} IS NOT (${folderPathExpression()})`;
}

const writer = createDerivedColumnWriter({
	table: schema.metadata,
	column: schema.metadata.folderPath,
	primaryKeyColumn: schema.metadata.id,
	set: { folderPath: folderPathExpression() },
	expression: folderPathExpression(),
	driftExpression: driftExpression(),
});

/** Recomputes the stored folder after files were linked, re-pointed or removed. */
export const refreshFolderPath = writer.refresh;

/**
 * Idempotent fill for databases created before the column existed. The `LIMIT 1`
 * probe keeps later boots from issuing a write statement when every folder
 * agrees with the linked files; the repair is unchanged when one does not.
 */
export const backfillFolderPath = writer.backfill;

/** Titles whose stored folder disagrees with their linked files, for `db:check`. */
export const findFolderPathDrift = writer.findDrift;

/**
 * Recomputes every title holding a media file in this library. A library path
 * edit changes the min path of exactly those titles, so this runs once per
 * changed path set (batched by chunk), never per file.
 */
export async function refreshFolderPathForLibrary(libraryId: string, tx?: DatabaseTransaction): Promise<void> {
	const client = databaseFactory.getClient({ tx });
	const titles = await client
		.selectDistinct({ id: schema.mediaFiles.metadataId })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.libraryId, libraryId));

	await refreshFolderPath(
		titles.map((row) => row.id),
		tx,
	);
}
