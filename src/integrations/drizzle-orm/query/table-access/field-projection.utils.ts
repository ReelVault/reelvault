import type { FieldsConfig, SelectFields } from "@reelvault/sdk/common";
import { getTableColumns, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTables, DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { hasEntry, unique } from "@/utils/array/array.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";

import { applyWindow, selectMany } from "./select.builder";
import type { ProjectedSelectParams, TableAccessBase, TableSelect } from "./table-access.types";

const projectionCache = new MemoryCache<Record<string, SQLiteColumn>>({ ttlMs: -1, maxSize: 1000, name: "projection" });

/**
 * Per-fields-array memo of the sorted-unique key segment. `parseFields`
 * shares one `fields` array across its per-call wrappers, so the array
 * identity is stable between requests for the same projection; derived
 * configs (cursor/offset pages appending `id`) carry a fresh array and
 * simply miss. The stored length guards an in-place push/splice of the
 * array. Segments stay the canonical sorted-unique form, so reordered or
 * duplicated spellings still share one cache entry; the raw `__original`
 * string is deliberately not used — derived configs retain a stale one.
 */
const fieldsSegmentCache = new WeakMap<object, { size: number; segment: string }>();

export function fieldsSegment(fields: readonly string[]): string {
	const cached = fieldsSegmentCache.get(fields);
	if (cached && cached.size === fields.length) return cached.segment;

	// Byte-identical to `unique(fields).toSorted().join(",")`: sorting first
	// makes duplicates adjacent, so the dedupe is a previous-value check and
	// no Set has to be materialized (measured ~0.69 vs ~1.20 µs at 18 fields).
	const sorted = fields.toSorted();
	let segment = "";
	let previous: string | undefined;
	for (const field of sorted) {
		if (field === previous) continue;
		segment += previous === undefined ? field : `,${field}`;
		previous = field;
	}
	fieldsSegmentCache.set(fields, { size: fields.length, segment });

	return segment;
}

/** The `required` half of a cache key, byte-identical to sorting it (deduplicated for projections). */
function requiredKey(required: readonly string[], dedupe: boolean): string {
	if (required.length === 0) return "";
	if (required.length === 1) return required[0] ?? "";
	if (dedupe) return unique(required).toSorted().join(",");

	return [...required].toSorted().join(",");
}

/**
 * The projected column set for one fields config, from the same cache
 * `selectManyWithFields` uses. Undefined when the config requests no fields:
 * the caller then selects the whole table. Exported for readers that compose
 * their own statement (a UNION ALL branch) but must project exactly like the
 * plain select path.
 */
export function projectionFor<TTable extends DatabaseTables>(
	repository: TableAccessBase<TTable>,
	fields: FieldsConfig | undefined,
	required: readonly string[] = [],
): Record<string, SQLiteColumn> | undefined {
	if (!fields?.fields.length) return undefined;

	const fieldsKey = `${repository.tableName}|${fieldsSegment(fields.fields)}|${requiredKey(required, true)}`;

	return projectionCache.get(fieldsKey) ?? buildProjection(repository, fieldsKey, fields.fields, required);
}

export function selectManyWithFields<TTable extends DatabaseTables, F extends string>(
	repository: TableAccessBase<TTable>,
	params: ProjectedSelectParams<F>,
): Promise<Array<SelectFields<TableSelect<TTable>, F>>>;

export async function selectManyWithFields<TTable extends DatabaseTables>(
	repository: TableAccessBase<TTable>,
	params: ProjectedSelectParams<string>,
): Promise<unknown[]> {
	const { fields, required = [], ...rest } = params;
	const selection = projectionFor(repository, fields, required);
	if (!selection) return await selectMany(repository, rest);

	const client = databaseFactory.getClient({ tx: rest.tx });
	const baseQuery = client.select(selection).from(repository.table).where(rest.where).$dynamic();

	return await applyWindow(baseQuery, rest);
}

function buildProjection<TTable extends DatabaseTables>(
	repository: TableAccessBase<TTable>,
	fieldsKey: string,
	fields: readonly string[],
	required: readonly string[],
): Record<string, SQLiteColumn> {
	const requested = new Set([...fields.filter((field) => !field.includes(".")), ...required]);
	const columns: Record<string, SQLiteColumn> = getTableColumns(repository.table);
	const selection = pickColumns(columns, requested);

	const hasEntries = hasEntry(selection);
	if (!hasEntries) return columns;

	projectionCache.set(fieldsKey, selection);

	return selection;
}

/**
 * Picks the `requested`/`required` columns out of a table's column record.
 * Shared primitive behind the field-projection builders (`buildProjection`,
 * `selectColumns`, `buildRelationProjection`). An empty pick stays empty;
 * callers that fall back to "all columns" handle that themselves.
 */
export function pickColumns(
	columns: Record<string, SQLiteColumn>,
	requested: ReadonlySet<string>,
	required: readonly string[] = [],
): Record<string, SQLiteColumn> {
	const requiredFields = new Set(required);
	const selection: Record<string, SQLiteColumn> = {};
	for (const [name, column] of Object.entries(columns)) {
		if (requiredFields.has(name) || requested.has(name)) selection[name] = column;
	}

	return selection;
}

/**
 * Column sets are picked per request, and the same requested set comes back
 * on every request for the same table — the explicit-projection readers
 * memoize those sets (`relationFieldsBySegment`, `nestedRelationFields`), so
 * the pick is cached by the set's identity instead of rebuilding a sorted
 * key from it per call. Entries die with the set/columns (WeakMap), and
 * the stored size guards an in-place add/delete on the set.
 */
const pickedColumnsCache = new WeakMap<object, WeakMap<object, { size: number; byRequired: Map<string, Record<string, SQLiteColumn>> }>>();

/** {@link pickColumns} with the pick cached per column set, requested set and required list. */
export function pickColumnsCached(
	columns: Record<string, SQLiteColumn>,
	requested: ReadonlySet<string>,
	required: readonly string[] = [],
): Record<string, SQLiteColumn> {
	let byRequested = pickedColumnsCache.get(columns);
	if (!byRequested) {
		byRequested = new WeakMap();
		pickedColumnsCache.set(columns, byRequested);
	}

	let entry = byRequested.get(requested);
	if (!entry || entry.size !== requested.size) {
		entry = { size: requested.size, byRequired: new Map() };
		byRequested.set(requested, entry);
	}

	const key = requiredKey(required, false);
	const cached = entry.byRequired.get(key);
	if (cached) return cached;

	const selection = pickColumns(columns, requested, required);
	if (entry.byRequired.size < 1000) entry.byRequired.set(key, selection);

	return selection;
}

export async function selectFirstWithFields<TTable extends DatabaseTables, F extends string>(
	repository: TableAccessBase<TTable>,
	params: {
		where?: SQL | undefined;
		tx?: DatabaseTransaction | undefined;
		fields?: FieldsConfig<F> | undefined;
		required?: readonly string[] | undefined;
	} = {},
): Promise<SelectFields<TableSelect<TTable>, F> | undefined> {
	return (await selectManyWithFields(repository, { ...params, limit: 1 }))[0];
}
