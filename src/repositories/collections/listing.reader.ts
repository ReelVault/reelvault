import { and, count, eq, exists, getTableColumns, type SQL, sql } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";

export interface QualifyingScope {
	where?: SQL | undefined;
	minItems: number;
	tx?: DatabaseTransaction | undefined;
}

export interface QualifyingPage extends QualifyingScope {
	orderBy?: SQL | undefined;
	limit: number;
	offset: number;
}

export type QualifyingCollectionRow = typeof schema.collections.$inferSelect;

export interface QualifyingCollectionPage {
	rows: QualifyingCollectionRow[];
	/** Total qualifying rows, read from the window function rather than a second statement. */
	total: number;
}

/**
 * Collections whose metadata-item count meets `minItems`. The previous
 * grouped join counted every junction row of the whole catalog; probing for
 * the `minItems`-th row rides the (collection_id, metadata_id) index and
 * stops after `minItems` entries per collection — O(collections × minItems)
 * instead of O(junction rows).
 */
function qualifyingWhere({ where, minItems, tx }: QualifyingScope): SQL | undefined {
	const client = databaseFactory.getClient({ tx });
	const minimumCount = Math.max(minItems, 1);
	// EXISTS only asks for one row, so `LIMIT minimumCount` alone matched every
	// non-empty collection. OFFSET minimumCount - 1 makes it probe for the
	// minimumCount-th row instead.
	const qualifies = exists(
		client
			.select({ one: sql`1` })
			.from(schema.metadataCollections)
			.where(eq(schema.metadataCollections.collectionId, schema.collections.id))
			.limit(1)
			.offset(minimumCount - 1),
	);

	return and(where, qualifies);
}

/** Total collections meeting the `minItems` threshold, computed in SQL (no id materialization). */
export async function countQualifyingCollections(scope: QualifyingScope): Promise<number> {
	const [row] = await databaseFactory
		.getClient({ tx: scope.tx })
		.select({ value: count() })
		.from(schema.collections)
		.where(qualifyingWhere(scope));

	return row?.value ?? 0;
}

/**
 * Ordered page of qualifying collection rows — pushes LIMIT/OFFSET into SQL and
 * returns full rows, so pagination hydrates them directly instead of re-reading
 * them by id (one statement less per page).
 */
export async function findQualifyingCollectionRows({ orderBy, limit, offset, ...scope }: QualifyingPage) {
	const client = databaseFactory.getClient({ tx: scope.tx });
	const base = client.select().from(schema.collections).where(qualifyingWhere(scope));
	const ordered = orderBy ? base.orderBy(orderBy) : base;

	return await ordered.limit(limit).offset(offset);
}

/**
 * Page rows and the qualifying total in one statement. `count(*) over()` sees
 * every row after WHERE but before LIMIT/OFFSET, so the total costs no extra
 * scan on a page that has rows. An off-the-end page has no row to carry the
 * window value, so only that rare case falls back to the COUNT query.
 */
export async function findQualifyingCollectionPage({
	orderBy,
	limit,
	offset,
	...scope
}: QualifyingPage): Promise<QualifyingCollectionPage> {
	const client = databaseFactory.getClient({ tx: scope.tx });
	const base = client
		.select({
			...getTableColumns(schema.collections),
			total: sql<number>`count(*) over()`.as("total"),
		})
		.from(schema.collections)
		.where(qualifyingWhere(scope));
	const ordered = orderBy ? base.orderBy(orderBy) : base;
	const rows = await ordered.limit(limit).offset(offset);
	const total = rows[0]?.total;

	if (total === undefined) {
		if (offset === 0) return { rows: [], total: 0 };

		return { rows: [], total: await countQualifyingCollections(scope) };
	}

	return { rows: rows.map(({ total: _total, ...row }) => row), total };
}
