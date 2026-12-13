import type { schema } from "@/integrations/drizzle-orm/database.schema";

type RefreshColumnName =
	| "title"
	| "originalTitle"
	| "overview"
	| "tagline"
	| "releaseDate"
	| "status"
	| "budget"
	| "revenue"
	| "popularity"
	| "hasMissingTranslation";

/** The provider-written columns a refresh may rewrite. A key that is absent or `undefined` is left alone. */
export type MetadataRefreshValues = {
	[Column in RefreshColumnName]?: NonNullable<(typeof schema.metadata.$inferInsert)[Column]> | undefined;
};

export type MetadataRefreshColumn = keyof MetadataRefreshValues;

export const METADATA_REFRESH_COLUMNS = [
	"title",
	"originalTitle",
	"overview",
	"tagline",
	"releaseDate",
	"status",
	"budget",
	"revenue",
	"popularity",
	"hasMissingTranslation",
] as const satisfies readonly MetadataRefreshColumn[];

/**
 * Provider popularity moves a little on every fetch. A stored value within this
 * share of the new one is kept, so the drift does not rewrite the row and its
 * popularity indexes on every refresh. The stored value never lags the
 * provider by more than this share, because each comparison starts from it.
 */
export const POPULARITY_REFRESH_TOLERANCE = 0.01;

export type StoredRefreshValues = { [Column in MetadataRefreshColumn]?: NonNullable<MetadataRefreshValues[Column]> | null | undefined };

function popularityChanged(stored: number | null | undefined, next: number): boolean {
	if (stored === null || stored === undefined) return true;

	return Math.abs(next - stored) > Math.abs(stored) * POPULARITY_REFRESH_TOLERANCE;
}

function differs(
	column: MetadataRefreshColumn,
	stored: StoredRefreshValues,
	next: NonNullable<MetadataRefreshValues[MetadataRefreshColumn]>,
): boolean {
	if (column === "popularity") return typeof next === "number" && popularityChanged(stored.popularity, next);

	return stored[column] !== next;
}

/**
 * The columns of `values` that differ from the stored row. SQLite rewrites every
 * index of a column named in `SET` whether or not the value changed, and the
 * full-text triggers fire on a named title, so the update names only these.
 */
export function changedRefreshColumns(stored: StoredRefreshValues, values: MetadataRefreshValues): MetadataRefreshValues {
	const changed: MetadataRefreshValues = {};
	for (const column of METADATA_REFRESH_COLUMNS) {
		const next = values[column];
		if (next !== undefined && differs(column, stored, next)) Object.assign(changed, { [column]: next });
	}

	return changed;
}
