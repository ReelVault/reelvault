import { eq, type SQL, sql } from "drizzle-orm";
import type { AnySQLiteInsert, SQLiteColumn } from "drizzle-orm/sqlite-core";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTables, DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { excludedColumn } from "@/integrations/drizzle-orm/query/database-helper.utils";
import type { SchemaTable, TableInsertValue } from "@/integrations/drizzle-orm/query/table-access/table-access.types";
import { runInTransaction } from "@/integrations/drizzle-orm/query/transaction.utils";

/** Counters that disagree with the live rows; zero means every writer path kept the summary current. */
export interface SummaryCounterDrift {
	count: number;
	differences: string[];
}

interface SummaryCounterDefinition<TTable extends DatabaseTables, K extends string> {
	tableName: TTable;
	/** The singleton row's identity column (`id`, holding `1`). */
	idColumn: SQLiteColumn;
	columnKeys: readonly K[];
	columns: Record<K, SQLiteColumn>;
	emptyStat: () => Record<K, number>;
	toInsertValues: (stat: Readonly<Record<K, number>>) => TableInsertValue<TTable>;
	/** Current counter values, read from the live rows. Shared by rebuild and drift checks. */
	readLiveStats: (tx?: DatabaseTransaction) => Promise<Readonly<Record<K, number>>>;
}

/** Adds (`sign = 1`) or removes (`sign = -1`) every counter of `source` into `target`. */
export function addSummaryDelta<K extends string>(
	target: Record<K, number>,
	source: Readonly<Record<K, number>>,
	sign: 1 | -1,
	columnKeys: readonly K[],
): void {
	for (const key of columnKeys) target[key] = (target[key] ?? 0) + sign * (source[key] ?? 0);
}

function isEmptySummaryDelta<K extends string>(columnKeys: readonly K[], delta: Readonly<Record<K, number>>): boolean {
	return columnKeys.every((key) => (delta[key] ?? 0) === 0);
}

/** The `column = column + delta` update set for one summary table's counter columns. */
export function summaryIncrementSet<K extends string>(
	columnKeys: readonly K[],
	columns: Record<K, SQLiteColumn>,
	delta: Readonly<Record<K, number>>,
): Record<string, SQL> {
	const set: Record<string, SQL> = {};
	for (const key of columnKeys) {
		const column = columns[key];
		if (column) set[key] = sql`${column} + ${delta[key] ?? 0}`;
	}

	return set;
}

function summaryReplaceSet<K extends string>(columnKeys: readonly K[], columns: Record<K, SQLiteColumn>): Record<string, SQL> {
	const set: Record<string, SQL> = {};
	for (const key of columnKeys) {
		const column = columns[key];
		if (column) set[key] = excludedColumn(column);
	}

	return set;
}

/**
 * Counters whose stored value disagrees with the live one, formatted as
 * `<prefix><column>: summary <stored>, live <live>`. An empty prefix names a
 * catalog-wide counter; a library prefix names that library's row.
 */
export function diffSummaryCounters<K extends string>(
	columnKeys: readonly K[],
	summary: Readonly<Record<K, number>>,
	live: Readonly<Record<K, number>>,
	prefix = "",
): string[] {
	const differences: string[] = [];
	for (const key of columnKeys) {
		const summaryValue = summary[key] ?? 0;
		const liveValue = live[key] ?? 0;
		if (summaryValue !== liveValue) differences.push(`${prefix}${key}: summary ${summaryValue}, live ${liveValue}`);
	}

	return differences;
}

/**
 * One catalog-wide summary counter: a singleton table (`id = 1`) whose columns
 * are maintained by delta upserts in the same transaction as every source-row
 * change, rebuilt from the live rows at boot, and drift-checked against them.
 *
 * Presence of the row is pinned per process: `undefined` means no boot has
 * initialized it yet (or the database was replaced), so writers fall back to
 * leaving deltas out and readers use the live aggregate. A non-transactional
 * answer is pinned; a transactional read sees uncommitted state and pins nothing.
 */
export function defineCatalogSummaryCounter<TTable extends DatabaseTables, K extends string>(
	definition: SummaryCounterDefinition<TTable, K>,
) {
	const table: SchemaTable[TTable] = schema[definition.tableName];
	let present: boolean | undefined;

	async function readPresence(tx?: DatabaseTransaction): Promise<boolean> {
		const client = databaseFactory.getClient({ tx });
		const rows = await client.select({ id: definition.idColumn }).from(table).where(eq(definition.idColumn, 1)).limit(1);

		return rows.length > 0;
	}

	async function has(tx?: DatabaseTransaction): Promise<boolean> {
		if (present !== undefined) return present;

		const found = await readPresence(tx);
		if (!tx) present = found;

		return found;
	}

	async function get(tx?: DatabaseTransaction): Promise<Record<K, number> | undefined> {
		const selection: Record<string, SQL<number>> = {};
		for (const key of definition.columnKeys) {
			const column = definition.columns[key];
			if (column) selection[key] = sql<number>`${column}`.mapWith(Number);
		}

		const client = databaseFactory.getClient({ tx });
		const [row] = await client.select(selection).from(table).where(eq(definition.idColumn, 1)).limit(1);
		if (!row) return undefined;

		const stat = definition.emptyStat();
		for (const key of definition.columnKeys) stat[key] = row[key] ?? 0;

		return stat;
	}

	async function upsertStat(stat: Readonly<Record<K, number>>, set: Record<string, SQL>, tx?: DatabaseTransaction): Promise<void> {
		const client = databaseFactory.getClient({ tx });
		const query = client.insert(table).values(definition.toInsertValues(stat));
		// A generic table defeats Drizzle's conflict-set inference. Widening only
		// for the config call keeps the insert values typed by the definition.
		const configurable: AnySQLiteInsert = query;
		configurable.onConflictDoUpdate({ target: definition.idColumn, set });
		await query;
	}

	return {
		has,

		/** Pins the boot answer once if no read already did, so per-write delta checks no longer re-read the row. */
		initializeCache: async (): Promise<void> => {
			if (present !== undefined) return;

			present = await readPresence();
		},

		/** A rebuild creates the summary; its write is committed before this runs. */
		markPresent: (): void => {
			present = true;
		},

		/** Forgets the answer after the database file is replaced by a restore. */
		resetCache: (): void => {
			present = undefined;
		},

		get,

		/** Adds a signed delta to every counter in one upsert; no-op until the boot rebuild created the summary. */
		applyDelta: async (delta: Readonly<Record<K, number>>, tx?: DatabaseTransaction): Promise<void> => {
			if (isEmptySummaryDelta(definition.columnKeys, delta) || !(await has(tx))) return;

			await upsertStat(delta, summaryIncrementSet(definition.columnKeys, definition.columns, delta), tx);
		},

		/** Writes the given counters over the summary row; a caller-owned transaction's owner marks presence on commit. */
		replaceStats: async (stat: Readonly<Record<K, number>>, tx?: DatabaseTransaction): Promise<void> => {
			await upsertStat(stat, summaryReplaceSet(definition.columnKeys, definition.columns), tx);
			if (!tx) present = true;
		},

		/**
		 * Seeds the summary from the live rows once, and serves as the repair path
		 * after a drift report. Does not mark presence: the owning repository
		 * marks it once its transaction has committed (`replaceStats` marks its
		 * own when called without a transaction).
		 */
		rebuild: async (tx?: DatabaseTransaction): Promise<void> => {
			await runInTransaction(tx, async (runTx) => {
				const live = await definition.readLiveStats(runTx);
				await upsertStat(live, summaryReplaceSet(definition.columnKeys, definition.columns), runTx);
			});
		},

		/**
		 * Counters that disagree with the live rows. An absent summary is
		 * pre-backfill state, not drift.
		 */
		findDrift: async (tx?: DatabaseTransaction): Promise<SummaryCounterDrift> => {
			const summary = await get(tx);
			if (!summary) return { count: 0, differences: [] };

			const live = await definition.readLiveStats(tx);
			const differences = diffSummaryCounters(definition.columnKeys, summary, live);

			return { count: differences.length, differences };
		},
	};
}
