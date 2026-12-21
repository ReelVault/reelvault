import { sql } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { titleSortKeySql } from "@/integrations/drizzle-orm/utils/title-sort-key.utils";

import { createDerivedColumnWriter } from "./derived-column.writer";

/**
 * The stored folded keys the title indexes and ORDER BYs read, so a metadata
 * write pays the fold once here instead of once per index. `titleSortKey` (the
 * JavaScript twin used for keyset cursors) must agree with these expressions —
 * it is the same fold, and the writer tests pin the stored values to it.
 */
function titleKeyExpression() {
	return titleSortKeySql(schema.metadata.title);
}

/** NULL-safe disagreement: SQLite's `IS NOT` compares NULLs as equal values. */
function titleKeyDriftExpression() {
	return sql`${schema.metadata.titleKey} IS NOT (${titleKeyExpression()})`;
}

const titleKeyWriter = createDerivedColumnWriter({
	table: schema.metadata,
	column: schema.metadata.titleKey,
	primaryKeyColumn: schema.metadata.id,
	set: { titleKey: titleKeyExpression() },
	expression: titleKeyExpression(),
	driftExpression: titleKeyDriftExpression(),
});

/** The sort-title key falls back to the title when no manual override is stored. */
function sortTitleKeyExpression() {
	return titleSortKeySql(sql`COALESCE(${schema.metadata.sortTitle}, ${schema.metadata.title})`);
}

/** NULL-safe disagreement: SQLite's `IS NOT` compares NULLs as equal values. */
function sortTitleKeyDriftExpression() {
	return sql`${schema.metadata.sortTitleKey} IS NOT (${sortTitleKeyExpression()})`;
}

const sortTitleKeyWriter = createDerivedColumnWriter({
	table: schema.metadata,
	column: schema.metadata.sortTitleKey,
	primaryKeyColumn: schema.metadata.id,
	set: { sortTitleKey: sortTitleKeyExpression() },
	expression: sortTitleKeyExpression(),
	driftExpression: sortTitleKeyDriftExpression(),
});

/** Recomputes both stored keys after the title or sort title of these titles changed. */
export async function refreshSortKeys(metadataIds: readonly string[], tx?: DatabaseTransaction): Promise<void> {
	await titleKeyWriter.refresh(metadataIds, tx);
	await sortTitleKeyWriter.refresh(metadataIds, tx);
}

/**
 * Idempotent fill for databases created before the columns existed. The `LIMIT 1`
 * probe keeps later boots from issuing a write statement when every stored key
 * agrees with its title; the repair is unchanged when one does not.
 */
export const backfillTitleKey = titleKeyWriter.backfill;

/** Idempotent fill for the sort-title key; see `backfillTitleKey`. */
export const backfillSortTitleKey = sortTitleKeyWriter.backfill;

/** Titles whose stored title key disagrees with their title, for `db:check`. */
export const findTitleKeyDrift = titleKeyWriter.findDrift;

/** Titles whose stored sort-title key disagrees with their titles, for `db:check`. */
export const findSortTitleKeyDrift = sortTitleKeyWriter.findDrift;
