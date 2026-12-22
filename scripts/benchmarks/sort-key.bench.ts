/**
 * Insert-cost proof for the stored title sort keys (1.7.0).
 *
 * Builds the same metadata-shaped table twice in fresh temp files:
 *   OLD — the eight production indexes over the 136-REPLACE fold expression;
 *   NEW — `title_key`/`sort_title_key` columns filled in JS at insert time,
 *         with the same eight indexes as plain column indexes.
 * Each round inserts `args.rows` (default 5000) realistic titles in one
 * transaction and times the batch; index bytes come from `dbstat` and the
 * file size from disk after close. The first page of each ordering is also
 * compared, so a variant whose order disagrees fails the task.
 *
 * Usage: bun run scripts/benchmark.script.ts sort-key [--rows 5000]
 */

import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { metric, printTable, suiteArgs, task } from "benchkit";
import { sql } from "drizzle-orm";
import { drizzle, type SQLiteBunDatabase } from "drizzle-orm/bun-sqlite";

import { titleSortKey, titleSortKeySql } from "@/integrations/drizzle-orm/utils/title-sort-key.utils";

export const meta = { optIn: true, description: "Metadata insert cost: fold-expression indexes (OLD) vs stored title keys (NEW)" };

const args = suiteArgs();
const ROUNDS = 5;

const INDEX_NAMES = [
	"metadata_type_sort_title_nocase_id_idx",
	"metadata_title_key_id_latest_media_idx",
	"metadata_sort_title_nocase_id_idx",
	"metadata_type_title_id_latest_media_idx",
	"metadata_has_poster_type_title_id_idx",
	"metadata_has_poster_title_id_idx",
	"metadata_status_title_id_idx",
	"metadata_origin_country_title_id_idx",
] as const;

const TITLES = [
	"Łowca androidów",
	"The Matrix",
	"Żniwa",
	"Škola",
	"Straße",
	"Æon Flux",
	"Œuvre",
	"Smörgåsbord",
	"Gdańsk",
	"Ťažký deň",
	"București",
	"København",
	"Éclair",
	"Ärger im Paradies",
	"Привет",
	"東京物語",
	"12 Angry Men",
	"Zwierzogród",
	"Ñandú",
	"Øresund",
	"Café au lait",
	"Naïve",
	"Zürich",
	"Đakovo",
	"Lalka",
	"Sen",
	"Heat",
	"Amélie",
	"千と千尋の神隠し",
	"Gwiezdne wojny",
] as const;

interface SeedRow {
	id: string;
	title: string;
	sortTitle: string | null;
	type: string;
	status: string | null;
	originCountry: string | null;
	hasPoster: number;
	latestMediaCreatedAt: number | null;
}

function seedRows(count: number): SeedRow[] {
	const statuses = ["Released", "Returning Series", "Ended", null] as const;
	const countries = ["US", "GB", "JP", "DE", "PL"] as const;
	const base = 1_760_000_000;
	return Array.from({ length: count }, (_, index) => {
		const template = TITLES[index % TITLES.length] ?? "Title";
		return {
			id: `meta-${String(index).padStart(7, "0")}`,
			title: `${template} ${1000 + index}`,
			sortTitle: index % 10 === 0 ? (TITLES[(index * 7) % TITLES.length] ?? null) : null,
			type: index % 3 === 0 ? "tv_show" : "movie",
			status: statuses[index % statuses.length] ?? null,
			originCountry: countries[index % countries.length] ?? null,
			hasPoster: index % 2,
			latestMediaCreatedAt: index % 7 === 0 ? null : base - index * 60,
		};
	});
}

/** The production fold expression as raw SQL text, rendered through Drizzle's builder. */
function foldText(db: SQLiteBunDatabase, expression: ReturnType<typeof sql>): string {
	const rendered = db
		.select({ k: titleSortKeySql(expression) })
		.from(sql`(SELECT 1)`)
		.toSQL().sql;
	const prefix = "select ";
	const suffix = " from (SELECT 1)";
	if (!(rendered.startsWith(prefix) && rendered.endsWith(suffix))) throw new Error(`unexpected fold rendering: ${rendered.slice(0, 40)}`);
	return rendered.slice(prefix.length, -suffix.length);
}

function createSchema(database: Database, variant: "old" | "new"): { titleOrder: string } {
	const db = drizzle({ client: database });
	const titleFold = foldText(db, sql`title`);
	const sortFold = foldText(db, sql`COALESCE(sort_title, title)`);
	const titleKey = variant === "old" ? titleFold : "title_key";
	const sortKey = variant === "old" ? sortFold : "sort_title_key";
	const keyColumns = variant === "old" ? "" : ", title_key text, sort_title_key text";

	database.run(
		`CREATE TABLE metadata (id text PRIMARY KEY NOT NULL, title text NOT NULL, sort_title text, type text NOT NULL, status text, origin_country text, has_poster integer NOT NULL DEFAULT 0, latest_media_created_at integer${keyColumns})`,
	);
	const indexes = [
		`CREATE INDEX metadata_type_sort_title_nocase_id_idx ON metadata (type, ${sortKey}, id)`,
		`CREATE INDEX metadata_title_key_id_latest_media_idx ON metadata (${titleKey}, id, latest_media_created_at)`,
		`CREATE INDEX metadata_sort_title_nocase_id_idx ON metadata (${sortKey}, id)`,
		`CREATE INDEX metadata_type_title_id_latest_media_idx ON metadata (type, ${titleKey}, id, latest_media_created_at)`,
		`CREATE INDEX metadata_has_poster_type_title_id_idx ON metadata (has_poster, type, ${titleKey}, id)`,
		`CREATE INDEX metadata_has_poster_title_id_idx ON metadata (has_poster, ${titleKey}, id)`,
		`CREATE INDEX metadata_status_title_id_idx ON metadata (status, ${titleKey}, id)`,
		`CREATE INDEX metadata_origin_country_title_id_idx ON metadata (origin_country, ${titleKey}, id)`,
	];
	for (const index of indexes) database.run(index);

	return { titleOrder: titleKey };
}

function insertRows(database: Database, variant: "old" | "new", rows: readonly SeedRow[]): number {
	const insert =
		variant === "old"
			? database.prepare(
					"INSERT INTO metadata (id, title, sort_title, type, status, origin_country, has_poster, latest_media_created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
				)
			: database.prepare(
					"INSERT INTO metadata (id, title, sort_title, title_key, sort_title_key, type, status, origin_country, has_poster, latest_media_created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				);

	const startedAt = performance.now();
	database.run("BEGIN");
	for (const row of rows) {
		if (variant === "old") {
			insert.run(row.id, row.title, row.sortTitle, row.type, row.status, row.originCountry, row.hasPoster, row.latestMediaCreatedAt);
		} else {
			insert.run(
				row.id,
				row.title,
				row.sortTitle,
				titleSortKey(row.title),
				titleSortKey(row.sortTitle ?? row.title),
				row.type,
				row.status,
				row.originCountry,
				row.hasPoster,
				row.latestMediaCreatedAt,
			);
		}
	}
	database.run("COMMIT");

	return performance.now() - startedAt;
}

function indexBytes(database: Database): number {
	let bytes = 0;
	for (const row of database
		.query<{ name: string; bytes: number }, []>("SELECT name, sum(pgsize) AS bytes FROM dbstat GROUP BY name")
		.all()) {
		if ((INDEX_NAMES as readonly string[]).includes(row.name)) bytes += row.bytes;
	}

	return bytes;
}

function firstPageIds(database: Database, orderExpression: string): string[] {
	return database
		.query<{ id: string }, []>(`SELECT id FROM metadata ORDER BY ${orderExpression}, id LIMIT 24`)
		.all()
		.map((row) => row.id);
}

function median(values: readonly number[]): number {
	const sorted = values.toSorted((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

interface VariantResult {
	variant: "old" | "new";
	insertMs: number[];
	indexBytes: number;
	fileBytes: number;
	firstPage: string[];
}

function runRound(variant: "old" | "new", rows: readonly SeedRow[]): Omit<VariantResult, "variant" | "insertMs"> & { insertMs: number } {
	const dir = mkdtempSync(join(tmpdir(), `rv-sortkey-${variant}-`));
	const file = join(dir, "bench.sqlite");
	const database = new Database(file);
	let insertMs = 0;
	let bytes = 0;
	let firstPage: string[] = [];
	try {
		const { titleOrder } = createSchema(database, variant);
		insertMs = insertRows(database, variant, rows);
		bytes = indexBytes(database);
		firstPage = firstPageIds(database, titleOrder);
	} finally {
		database.close();
	}
	const fileBytes = statSync(file).size;
	rmSync(dir, { recursive: true, force: true });

	return { insertMs, indexBytes: bytes, fileBytes, firstPage };
}

task("sort-key: insert OLD expression indexes vs NEW stored keys", () => {
	const rows = seedRows(args.rows);
	// Fresh database per round; variants alternate first-mover each round so order bias cancels.
	const collected: Record<"old" | "new", VariantResult> = {
		old: { variant: "old", insertMs: [], indexBytes: 0, fileBytes: 0, firstPage: [] },
		new: { variant: "new", insertMs: [], indexBytes: 0, fileBytes: 0, firstPage: [] },
	};
	for (let round = 0; round < ROUNDS; round++) {
		const order: Array<"old" | "new"> = round % 2 === 0 ? ["old", "new"] : ["new", "old"];
		for (const variant of order) {
			const result = runRound(variant, rows);
			collected[variant].insertMs.push(result.insertMs);
			collected[variant].indexBytes = result.indexBytes;
			collected[variant].fileBytes = result.fileBytes;
			collected[variant].firstPage = result.firstPage;
		}
	}
	const oldResult = collected.old;
	const newResult = collected.new;

	if (oldResult.firstPage.join(",") !== newResult.firstPage.join(",")) {
		throw new Error("OLD and NEW title orderings disagree on the first page");
	}

	const oldMedian = median(oldResult.insertMs);
	const newMedian = median(newResult.insertMs);
	printTable(
		`Insert ${args.rows} metadata rows (median of ${ROUNDS} rounds)`,
		["variant", "insert p50 (ms)", "insert rounds (ms)", "index bytes (dbstat)", "db file bytes"],
		[oldResult, newResult].map((result) => [
			result.variant === "old" ? "OLD fold-expression indexes" : "NEW stored title keys",
			median(result.insertMs).toFixed(1),
			result.insertMs.map((ms) => ms.toFixed(1)).join(", "),
			String(result.indexBytes),
			String(result.fileBytes),
		]),
	);
	console.log(
		`\n[sort-key] insert p50 ${oldMedian.toFixed(1)}ms (OLD) -> ${newMedian.toFixed(1)}ms (NEW); ` +
			`index bytes ${oldResult.indexBytes} -> ${newResult.indexBytes}; file bytes ${oldResult.fileBytes} -> ${newResult.fileBytes}`,
	);

	return {
		ok: true,
		data: {
			oldInsertP50Ms: oldMedian,
			newInsertP50Ms: newMedian,
			oldIndexBytes: oldResult.indexBytes,
			newIndexBytes: newResult.indexBytes,
			oldFileBytes: oldResult.fileBytes,
			newFileBytes: newResult.fileBytes,
			metrics: {
				"insert OLD p50 ms": metric(oldMedian, false),
				"insert NEW p50 ms": metric(newMedian, false),
				"index bytes OLD": metric(oldResult.indexBytes, false),
				"index bytes NEW": metric(newResult.indexBytes, false),
				"db file bytes OLD": metric(oldResult.fileBytes, false),
				"db file bytes NEW": metric(newResult.fileBytes, false),
			},
		},
	};
});
