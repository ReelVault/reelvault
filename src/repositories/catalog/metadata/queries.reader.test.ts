import { beforeEach, describe, expect, test } from "bun:test";

import { asc, desc, eq, type SQL, type SQLWrapper } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { keysetExpressionRowValueWhere, type SortValueCursor } from "@/integrations/drizzle-orm/query/keyset/keyset-cursor.utils";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";
import { metadataQueryMap } from "@/repositories/catalog/metadata-filters.utils";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { explainQueryPlan } from "../../../../tests/helpers/query-plan.helper";
import { seededRandom } from "../../../../tests/helpers/random.helper";
import { insertMetadata } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { backfillFolderPath } from "./folder-path.writer";
import type { MetadataPage } from "./keyset-page.utils";
import { findPage } from "./queries.reader";
import { refreshSortKeys } from "./sort-key.writer";

const db = useTestDatabase();

// The count cache is process-wide; another file's page can seed the same signature.
beforeEach(clearCountCache);

/** Runs `query` while recording every SQL text the repository prepares. */
async function captureStatements(query: () => Promise<unknown>): Promise<string[]> {
	const sqlite = db.sqlite();
	const nativeQuery = sqlite.query.bind(sqlite);
	const stub = stubMethod(sqlite, "query", nativeQuery);
	try {
		await query();
	} finally {
		stub.restore();
	}

	return stub.calls.map(([sql]) => String(sql));
}

const TITLES = [
	{ id: "m-1", title: "Alpha", sortTitle: null },
	{ id: "m-2", title: "alpha", sortTitle: null },
	{ id: "m-3", title: "Ąłatwy", sortTitle: null },
	{ id: "m-4", title: "Beta", sortTitle: "Aardvark" },
	{ id: "m-5", title: "Beta", sortTitle: "aardvark" },
	{ id: "m-6", title: "Zebra", sortTitle: "Ąski" },
] as const;

/** Duplicates, ASCII case ties, Polish letters and NULL sort overrides in one catalog. */
async function seedTitles(): Promise<void> {
	const base = Date.UTC(2026, 0, 1);
	await insertMetadata(
		db.client(),
		TITLES.map((row, index) => ({
			id: row.id,
			stableKey: row.id,
			title: row.title,
			sortTitle: row.sortTitle,
			type: "movie" as const,
			releaseDate: `2001-01-0${index + 1}`,
			createdAt: new Date(base + index * 1_000),
		})),
	);
	// Direct fixture insert: mirror the production writers' stored-key invariant.
	await refreshSortKeys(TITLES.map((row) => row.id));
}

async function walkPages(sortBy: "title" | "sortTitle", sortOrder: "asc" | "desc", limit = 2) {
	const ids: string[] = [];
	const hasMoreFlags: boolean[] = [];
	let cursor: string | undefined;
	for (let pageNumber = 0; pageNumber < 10; pageNumber++) {
		const page = await findPage({ limit, sortBy, sortOrder, ...(cursor ? { cursor } : {}) });
		ids.push(...page.data.map((row) => row.id));
		hasMoreFlags.push(page.hasMore);
		expect(page.page).toBe(1);
		expect(page.total).toBe(6);
		cursor = page.nextCursor;
		if (!cursor) break;
	}

	return { ids, hasMoreFlags };
}

function explainSeekPlan(where: SQL, sortColumn: SQLWrapper, order: "asc" | "desc"): string {
	const query = db
		.client()
		.select({ id: schema.metadata.id })
		.from(schema.metadata)
		.where(where)
		.orderBy(order === "asc" ? asc(sortColumn) : desc(sortColumn), order === "asc" ? asc(schema.metadata.id) : desc(schema.metadata.id))
		.toSQL();

	return db
		.sqlite()
		.query(`EXPLAIN QUERY PLAN ${query.sql}`)
		.all(...query.params.map(String))
		.map((row) => String((row as { detail: unknown }).detail))
		.join(" ");
}

describe("metadata keyset title pagination", () => {
	test.each([
		["title", "asc", ["m-3", "m-1", "m-2", "m-4", "m-5", "m-6"]],
		["title", "desc", ["m-6", "m-5", "m-4", "m-2", "m-1", "m-3"]],
		["sortTitle", "asc", ["m-4", "m-5", "m-3", "m-1", "m-2", "m-6"]],
		["sortTitle", "desc", ["m-6", "m-2", "m-1", "m-3", "m-5", "m-4"]],
	] as const)("walks every title by %s %s with no duplicates or skips", async (sortBy, sortOrder, expected) => {
		await seedTitles();

		const { ids, hasMoreFlags } = await walkPages(sortBy, sortOrder);

		expect(ids).toEqual([...expected]);
		expect(hasMoreFlags).toEqual([true, true, false]);
	});

	test("keeps numbered pages on offset paging for title sorting", async () => {
		await seedTitles();

		const first = await findPage({ limit: 2, page: 1, sortBy: "title", sortOrder: "asc" });
		const second = await findPage({ limit: 2, page: 2, sortBy: "title", sortOrder: "asc" });

		expect(first.data.map((row) => row.id)).toEqual(["m-3", "m-1"]);
		expect(second.data.map((row) => row.id)).toEqual(["m-2", "m-4"]);
		expect(second.page).toBe(2);
		expect(second.nextCursor).toBeUndefined();
	});

	test("refuses a title cursor on page two", async () => {
		await seedTitles();
		const first = await findPage({ limit: 2, sortBy: "title", sortOrder: "asc" });
		const cursor = first.nextCursor;
		if (!cursor) throw new Error("first title page did not return nextCursor");

		await expect(findPage({ limit: 2, page: 2, sortBy: "title", sortOrder: "asc", cursor })).rejects.toMatchObject({
			category: "validation",
			code: "validation.pagination_mode_conflict",
		});
	});

	test("refuses a title cursor on another sort or order", async () => {
		await seedTitles();
		const first = await findPage({ limit: 2, sortBy: "title", sortOrder: "asc" });
		const cursor = first.nextCursor;
		if (!cursor) throw new Error("first title page did not return nextCursor");

		await expect(findPage({ limit: 2, sortBy: "sortTitle", sortOrder: "asc", cursor })).rejects.toMatchObject({
			category: "validation",
			code: "validation.pagination_mode_conflict",
		});
		await expect(findPage({ limit: 2, sortBy: "title", sortOrder: "desc", cursor })).rejects.toMatchObject({
			category: "validation",
			code: "validation.pagination_mode_conflict",
		});
	});

	test("keeps the traversal exact when rows are deleted and inserted between pages", async () => {
		await seedTitles();
		const first = await findPage({ limit: 2, sortBy: "title", sortOrder: "asc" });
		const cursor = first.nextCursor;
		if (!cursor) throw new Error("first title page did not return nextCursor");

		await db.client().delete(schema.metadata).where(eq(schema.metadata.id, "m-4"));
		await db.client().delete(schema.metadata).where(eq(schema.metadata.id, "m-6"));
		await insertMetadata(db.client(), {
			id: "m-7",
			stableKey: "m-7",
			title: "Gamma",
			type: "movie",
			releaseDate: "2007-01-01",
			createdAt: new Date(Date.UTC(2026, 0, 2)),
		});
		await refreshSortKeys(["m-7"]);

		const ids = first.data.map((row) => row.id);
		let next: string | undefined = cursor;
		for (let pageNumber = 0; pageNumber < 10 && next; pageNumber++) {
			const page: MetadataPage<(typeof first.data)[number]> = await findPage<string>({
				limit: 2,
				sortBy: "title",
				sortOrder: "asc",
				cursor: next,
			});
			ids.push(...page.data.map((row) => row.id));
			next = page.nextCursor;
		}

		expect(ids).toEqual(["m-3", "m-1", "m-2", "m-5", "m-7"]);
	});
});

describe("metadata keyset lookahead page boundaries", () => {
	test("returns the literal cursor of the last row on a full title page", async () => {
		await seedTitles();

		const page = await findPage({ limit: 2, sortBy: "title", sortOrder: "asc" });

		expect(page.data.map((row) => row.id)).toEqual(["m-3", "m-1"]);
		expect(page.hasMore).toBe(true);
		expect(page.total).toBe(6);
		expect(page.nextCursor).toBe("eyJ2IjoxLCJzb3J0IjoidGl0bGUiLCJvcmRlciI6ImFzYyIsInNvcnRWYWx1ZSI6ImFscGhhIiwiaWQiOiJtLTEifQ");
	});

	test("returns no next cursor on a short title page", async () => {
		await seedTitles();

		const page = await findPage({ limit: 10, sortBy: "title", sortOrder: "asc" });

		expect(page.data.map((row) => row.id)).toEqual(["m-3", "m-1", "m-2", "m-4", "m-5", "m-6"]);
		expect(page.hasMore).toBe(false);
		expect(page.total).toBe(6);
		expect(page.nextCursor).toBeUndefined();
	});

	test("returns no next cursor when a title page ends exactly at the limit", async () => {
		await seedTitles();

		const page = await findPage({ limit: 6, sortBy: "title", sortOrder: "asc" });

		expect(page.data.map((row) => row.id)).toEqual(["m-3", "m-1", "m-2", "m-4", "m-5", "m-6"]);
		expect(page.hasMore).toBe(false);
		expect(page.total).toBe(6);
		expect(page.nextCursor).toBeUndefined();
	});

	test("returns a short last title page after a cursor with no next cursor", async () => {
		await seedTitles();

		const first = await findPage({ limit: 4, sortBy: "title", sortOrder: "asc" });
		const cursor = first.nextCursor;
		if (!cursor) throw new Error("first title page did not return nextCursor");
		const page = await findPage({ limit: 4, sortBy: "title", sortOrder: "asc", cursor });

		expect(first.data.map((row) => row.id)).toEqual(["m-3", "m-1", "m-2", "m-4"]);
		expect(first.nextCursor).toBe("eyJ2IjoxLCJzb3J0IjoidGl0bGUiLCJvcmRlciI6ImFzYyIsInNvcnRWYWx1ZSI6ImJldGEiLCJpZCI6Im0tNCJ9");
		expect(page.data.map((row) => row.id)).toEqual(["m-5", "m-6"]);
		expect(page.hasMore).toBe(false);
		expect(page.total).toBe(6);
		expect(page.nextCursor).toBeUndefined();
	});

	test("returns an empty title page when the type filter matches nothing", async () => {
		await seedTitles();

		const page = await findPage({ limit: 2, sortBy: "title", sortOrder: "asc", type: "tv_show" });

		expect(page.data.map((row) => row.id)).toEqual([]);
		expect(page.hasMore).toBe(false);
		expect(page.total).toBe(0);
		expect(page.nextCursor).toBeUndefined();
	});

	test("advances one title at a time from a limit of one", async () => {
		await seedTitles();

		const first = await findPage({ limit: 1, sortBy: "title", sortOrder: "asc" });
		const cursor = first.nextCursor;
		if (!cursor) throw new Error("first title page did not return nextCursor");
		const page = await findPage({ limit: 1, sortBy: "title", sortOrder: "asc", cursor });

		expect(first.data.map((row) => row.id)).toEqual(["m-3"]);
		expect(first.hasMore).toBe(true);
		expect(first.nextCursor).toBe("eyJ2IjoxLCJzb3J0IjoidGl0bGUiLCJvcmRlciI6ImFzYyIsInNvcnRWYWx1ZSI6ImFsYXR3eSIsImlkIjoibS0zIn0");
		expect(page.data.map((row) => row.id)).toEqual(["m-1"]);
		expect(page.hasMore).toBe(true);
		expect(page.total).toBe(6);
	});

	test("returns a filtered title page that ends exactly at the limit with no next cursor", async () => {
		await seedTitles();

		const page = await findPage({ limit: 2, sortBy: "title", sortOrder: "asc", title: "Beta" });

		expect(page.data.map((row) => row.id)).toEqual(["m-4", "m-5"]);
		expect(page.hasMore).toBe(false);
		expect(page.total).toBe(2);
		expect(page.nextCursor).toBeUndefined();
	});

	test("advances a filtered title page one row at a time", async () => {
		await seedTitles();

		const first = await findPage({ limit: 1, sortBy: "title", sortOrder: "asc", title: "Beta" });
		const cursor = first.nextCursor;
		if (!cursor) throw new Error("first filtered title page did not return nextCursor");
		const page = await findPage({ limit: 1, sortBy: "title", sortOrder: "asc", title: "Beta", cursor });

		expect(first.data.map((row) => row.id)).toEqual(["m-4"]);
		expect(first.hasMore).toBe(true);
		expect(first.nextCursor).toBe("eyJ2IjoxLCJzb3J0IjoidGl0bGUiLCJvcmRlciI6ImFzYyIsInNvcnRWYWx1ZSI6ImJldGEiLCJpZCI6Im0tNCJ9");
		expect(page.data.map((row) => row.id)).toEqual(["m-5"]);
		expect(page.hasMore).toBe(false);
		expect(page.total).toBe(2);
		expect(page.nextCursor).toBeUndefined();
	});
});

/** Fifty titles with one title prefix: the id tiebreaker is the only visible difference. */
const SHARED_PREFIX_IDS = [
	"sp-00",
	"sp-01",
	"sp-02",
	"sp-03",
	"sp-04",
	"sp-05",
	"sp-06",
	"sp-07",
	"sp-08",
	"sp-09",
	"sp-10",
	"sp-11",
	"sp-12",
	"sp-13",
	"sp-14",
	"sp-15",
	"sp-16",
	"sp-17",
	"sp-18",
	"sp-19",
	"sp-20",
	"sp-21",
	"sp-22",
	"sp-23",
	"sp-24",
	"sp-25",
	"sp-26",
	"sp-27",
	"sp-28",
	"sp-29",
	"sp-30",
	"sp-31",
	"sp-32",
	"sp-33",
	"sp-34",
	"sp-35",
	"sp-36",
	"sp-37",
	"sp-38",
	"sp-39",
	"sp-40",
	"sp-41",
	"sp-42",
	"sp-43",
	"sp-44",
	"sp-45",
	"sp-46",
	"sp-47",
	"sp-48",
	"sp-49",
] as const;

async function seedSharedPrefixTitles(): Promise<void> {
	const base = Date.UTC(2026, 0, 1);

	await insertMetadata(
		db.client(),
		SHARED_PREFIX_IDS.map((id, index) => ({
			id,
			stableKey: id,
			title: `Shared Prefix ${id}`,
			sortTitle: null,
			type: "movie" as const,
			releaseDate: "2001-01-01",
			createdAt: new Date(base + index * 1_000),
		})),
	);
	await refreshSortKeys([...SHARED_PREFIX_IDS]);
}

async function walkSharedPrefixPages(sortOrder: "asc" | "desc") {
	const first = await findPage({ limit: 20, sortBy: "title", sortOrder });
	const firstCursor = first.nextCursor;
	if (firstCursor === undefined) throw new Error("first shared-prefix page did not return nextCursor");
	const second = await findPage({ limit: 20, sortBy: "title", sortOrder, cursor: firstCursor });
	const secondCursor = second.nextCursor;
	if (secondCursor === undefined) throw new Error("second shared-prefix page did not return nextCursor");
	const third = await findPage({ limit: 20, sortBy: "title", sortOrder, cursor: secondCursor });

	return { first, second, third };
}

describe("metadata title pagination over a long shared prefix", () => {
	test("walks all fifty titles ascending with no repeat and no skip", async () => {
		await seedSharedPrefixTitles();

		const { first, second, third } = await walkSharedPrefixPages("asc");

		expect(first.data.map((row) => row.id)).toEqual(SHARED_PREFIX_IDS.slice(0, 20));
		expect(second.data.map((row) => row.id)).toEqual(SHARED_PREFIX_IDS.slice(20, 40));
		expect(third.data.map((row) => row.id)).toEqual(SHARED_PREFIX_IDS.slice(40, 50));
		expect(third.data).toHaveLength(10);
		expect([first.hasMore, second.hasMore, third.hasMore]).toEqual([true, true, false]);
		expect(third.nextCursor).toBeUndefined();
	});

	test("walks all fifty titles descending with no repeat and no skip", async () => {
		await seedSharedPrefixTitles();
		const descending = SHARED_PREFIX_IDS.toReversed();

		const { first, second, third } = await walkSharedPrefixPages("desc");

		expect(first.data.map((row) => row.id)).toEqual(descending.slice(0, 20));
		expect(second.data.map((row) => row.id)).toEqual(descending.slice(20, 40));
		expect(third.data.map((row) => row.id)).toEqual(descending.slice(40, 50));
		expect(third.data).toHaveLength(10);
		expect([first.hasMore, second.hasMore, third.hasMore]).toEqual([true, true, false]);
		expect(third.nextCursor).toBeUndefined();
	});
});

describe("NOCASE sortTitle cursor traversal", () => {
	const CASE_TIED_ROWS = [
		{ id: "nc-1", sortTitle: "Apple" },
		{ id: "nc-2", sortTitle: "apple" },
		{ id: "nc-3", sortTitle: "APPLE" },
	] as const;

	async function seedCaseTiedRows(rows: ReadonlyArray<{ id: string; sortTitle: string }>): Promise<void> {
		const base = Date.UTC(2026, 1, 1);
		await insertMetadata(
			db.client(),
			rows.map((row, index) => ({
				id: row.id,
				stableKey: row.id,
				title: `Title ${row.id}`,
				sortTitle: row.sortTitle,
				type: "movie" as const,
				releaseDate: `2002-02-${String(index + 1).padStart(2, "0")}`,
				createdAt: new Date(base + index * 1_000),
			})),
		);
		await refreshSortKeys(rows.map((row) => row.id));
	}

	async function walkCaseTiedPages(sortOrder: "asc" | "desc", limit: number, rowCount: number): Promise<string[]> {
		const ids: string[] = [];
		let cursor: string | undefined;
		for (let pageNumber = 0; pageNumber < rowCount + 2; pageNumber++) {
			const page = await findPage({ limit, sortBy: "sortTitle", sortOrder, ...(cursor ? { cursor } : {}) });
			ids.push(...page.data.map((row) => row.id));
			cursor = page.nextCursor;
			if (!cursor) break;
		}

		return ids;
	}

	test("pages three case-only variants once in each direction", async () => {
		await seedCaseTiedRows(CASE_TIED_ROWS);

		expect(await walkCaseTiedPages("asc", 2, CASE_TIED_ROWS.length)).toEqual(["nc-1", "nc-2", "nc-3"]);
	});

	test("pages case-only variants in descending order via the raw case cursor", async () => {
		await seedCaseTiedRows(CASE_TIED_ROWS);

		expect(await walkCaseTiedPages("desc", 2, CASE_TIED_ROWS.length)).toEqual(["nc-3", "nc-2", "nc-1"]);
	});

	test("pages every generated case-tied row exactly once in both directions", async () => {
		const random = seededRandom(0x4e4f4341);
		const bases = ["Alpha", "Beta", "Gamma"];

		for (let caseIndex = 0; caseIndex < 100; caseIndex++) {
			const rowCount = 1 + Math.floor(random() * 7);
			const limit = 1 + Math.floor(random() * 3);
			const rows = Array.from({ length: rowCount }, (_, index) => {
				const base = bases[Math.floor(random() * bases.length)] ?? "Alpha";
				const variantIndex = Math.floor(random() * 3);
				const variants = [base, base.toLowerCase(), base.toUpperCase()];

				return { id: `nc-${String(index).padStart(2, "0")}`, sortTitle: variants[variantIndex] ?? base };
			});
			if (rows.length > 1) {
				const first = rows[0];
				const tied = rows[1];
				if (first && tied) {
					tied.sortTitle =
						first.sortTitle === first.sortTitle.toLowerCase() ? first.sortTitle.toUpperCase() : first.sortTitle.toLowerCase();
				}
			}

			await db.client().delete(schema.metadata);
			await seedCaseTiedRows(rows);

			const expectedAscending = rows
				.toSorted((left, right) => {
					const leftKey = left.sortTitle.toLowerCase();
					const rightKey = right.sortTitle.toLowerCase();
					if (leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
					if (left.id !== right.id) return left.id < right.id ? -1 : 1;

					return 0;
				})
				.map((row) => row.id);

			expect(await walkCaseTiedPages("asc", limit, rowCount)).toEqual(expectedAscending);
			expect(await walkCaseTiedPages("desc", limit, rowCount)).toEqual(expectedAscending.toReversed());
		}
	});
});

describe("metadata keyset seek plans", () => {
	test("seeks the title index instead of scanning it", () => {
		const cursor: SortValueCursor = { sortValue: "beta", id: "m-4" };
		const where = keysetExpressionRowValueWhere(metadataQueryMap.orderBy.title, schema.metadata.id, cursor, "asc");

		const plan = explainSeekPlan(where, metadataQueryMap.orderBy.title, "asc");

		expect(plan).toContain("SEARCH metadata USING COVERING INDEX metadata_title_key_id_latest_media_idx");
		expect(plan).not.toContain("SCAN");
		expect(plan).not.toContain("TEMP B-TREE");
	});

	test("seeks the sortTitle index instead of scanning it", () => {
		const cursor: SortValueCursor = { sortValue: "beta", id: "m-4" };
		const where = keysetExpressionRowValueWhere(metadataQueryMap.orderBy.sortTitle, schema.metadata.id, cursor, "desc");

		const plan = explainSeekPlan(where, metadataQueryMap.orderBy.sortTitle, "desc");

		expect(plan).toContain("SEARCH metadata USING COVERING INDEX metadata_sort_title_nocase_id_idx");
		expect(plan).not.toContain("SCAN");
		expect(plan).not.toContain("TEMP B-TREE");
	});
});

describe("foldersFirst folder order", () => {
	/** Four titles: one fileless, one in lib-z, one in lib-a only, one in both libraries. */
	async function seedFolderTitles(): Promise<void> {
		await db
			.client()
			.insert(schema.libraries)
			.values([
				{ id: "lib-a", name: "A", type: "movies" },
				{ id: "lib-z", name: "Z", type: "movies" },
			]);
		await db
			.client()
			.insert(schema.libraryPaths)
			.values([
				{ id: "p-a", libraryId: "lib-a", stableKey: "p-a", path: "/media/a" },
				{ id: "p-z", libraryId: "lib-z", stableKey: "p-z", path: "/media/z" },
			]);
		await insertMetadata(db.client(), [
			{ id: "t-null", stableKey: "t-null", title: "Zulu", type: "movie", releaseDate: "2001-01-01" },
			{ id: "t-z", stableKey: "t-z", title: "Beta", type: "movie", releaseDate: "2001-01-01" },
			{ id: "t-a1", stableKey: "t-a1", title: "Alpha", type: "movie", releaseDate: "2001-01-01" },
			{ id: "t-a2", stableKey: "t-a2", title: "Gamma", type: "movie", releaseDate: "2001-01-01" },
		]);
		await db
			.client()
			.insert(schema.movies)
			.values([
				{ id: "movie-null", stableKey: "movie-null", metadataId: "t-null" },
				{ id: "movie-z", stableKey: "movie-z", metadataId: "t-z" },
				{ id: "movie-a1", stableKey: "movie-a1", metadataId: "t-a1" },
				{ id: "movie-a2", stableKey: "movie-a2", metadataId: "t-a2" },
			]);
		await db
			.client()
			.insert(schema.mediaFiles)
			.values([
				{ id: "f-z", libraryId: "lib-z", metadataId: "t-z", movieId: "movie-z", fileName: "z.mkv", filePath: "/media/z/z.mkv" },
				{ id: "f-a1", libraryId: "lib-a", metadataId: "t-a1", movieId: "movie-a1", fileName: "a1.mkv", filePath: "/media/a/a1.mkv" },
				{ id: "f-a2z", libraryId: "lib-z", metadataId: "t-a2", movieId: "movie-a2", fileName: "a2z.mkv", filePath: "/media/z/a2.mkv" },
				{ id: "f-a2a", libraryId: "lib-a", metadataId: "t-a2", movieId: "movie-a2", fileName: "a2a.mkv", filePath: "/media/a/a2.mkv" },
			]);
		await backfillFolderPath();
		await refreshSortKeys(["t-null", "t-z", "t-a1", "t-a2"]);
	}

	/** The order the correlated min(path) subquery produced before the stored column. */
	function legacyFolderOrder(libraryIds?: string[]): string[] {
		const libraryFilter =
			libraryIds === undefined
				? ""
				: ` AND m.id IN (SELECT mf.metadata_id FROM media_files mf WHERE mf.library_id IN ('${libraryIds.join("','")}'))`;
		const rows = db
			.sqlite()
			.query(
				`SELECT m.id AS id FROM metadata m WHERE 1 = 1${libraryFilter} ORDER BY coalesce((SELECT min(lp.path) FROM media_files mf2 INNER JOIN library_paths lp ON lp.library_id = mf2.library_id WHERE mf2.metadata_id = m.id), zeroblob(1)), m.title_key, m.id`,
			)
			.all() as Array<{ id: string }>;

		return rows.map((row) => row.id);
	}

	test("orders a page exactly as the correlated min(path) order did, filtered and unfiltered", async () => {
		await seedFolderTitles();

		const unfiltered = await findPage({ foldersFirst: true, limit: 10 });
		const filtered = await findPage({ foldersFirst: true, limit: 10, libraryIds: "lib-a" });

		expect(unfiltered.data.map((row) => row.id)).toEqual(["t-a1", "t-a2", "t-z", "t-null"]);
		expect(unfiltered.data.map((row) => row.id)).toEqual(legacyFolderOrder());
		expect(filtered.data.map((row) => row.id)).toEqual(["t-a1", "t-a2"]);
		expect(filtered.data.map((row) => row.id)).toEqual(legacyFolderOrder(["lib-a"]));
	});

	test("serves the folder-first page from the expression index instead of a temp B-tree", async () => {
		await seedFolderTitles();
		const statements = await captureStatements(() => findPage({ foldersFirst: true, limit: 2 }));

		const pageSql = statements.find((sql) => sql.includes('from "metadata"') && sql.includes("order by") && sql.includes("coalesce"));
		if (!pageSql) throw new Error(`The folder-first page query was not captured:\n${statements.join("\n")}`);

		const plan = explainQueryPlan(db.sqlite(), pageSql, [2]);

		expect(plan).toContain("USING INDEX metadata_folders_first_expr_idx");
		expect(plan).not.toContain("TEMP B-TREE");
	});
});

describe("unwatchedFirst partition", () => {
	/**
	 * Six titles in title order, two per decade, alternating watched/unwatched
	 * inside each decade: the partition and the group prefix can be told apart.
	 */
	const ROWS = [
		{ id: "uf-a", title: "Alpha", year: 1990, watched: true },
		{ id: "uf-b", title: "Bravo", year: 1990, watched: false },
		{ id: "uf-c", title: "Charlie", year: 2000, watched: true },
		{ id: "uf-d", title: "Delta", year: 2000, watched: false },
		{ id: "uf-e", title: "Echo", year: 2010, watched: true },
		{ id: "uf-f", title: "Foxtrot", year: 2010, watched: false },
	] as const;

	async function seedUnwatchedFirst(): Promise<void> {
		const client = db.client();
		// Inserted in reverse title order, so rowid order cannot pass for the ordered
		// branch order: a missing ORDER BY would visibly reorder the page.
		await insertMetadata(
			client,
			ROWS.toReversed().map((row) => ({
				id: row.id,
				stableKey: row.id,
				title: row.title,
				type: "movie" as const,
				releaseDate: `${row.year}-01-01`,
			})),
		);
		await client.insert(schema.libraries).values({ id: "uf-lib", name: "Library", type: "movies" });
		await client
			.insert(schema.movies)
			.values(ROWS.map((row) => ({ id: `movie-${row.id}`, stableKey: `movie-${row.id}`, metadataId: row.id })));
		await client.insert(schema.mediaFiles).values(
			ROWS.map((row) => ({
				id: `file-${row.id}`,
				libraryId: "uf-lib",
				metadataId: row.id,
				movieId: `movie-${row.id}`,
				fileName: `${row.id}.mkv`,
				filePath: `/media/${row.id}.mkv`,
			})),
		);
		await client.insert(schema.users).values({ id: "uf-user", name: "Viewer", email: "viewer@example.test", emailVerified: true });
		await client.insert(schema.profiles).values({ id: "uf-p1", userId: "uf-user", name: "Viewer" });
		await client.insert(schema.playbackProgress).values(
			ROWS.filter((row) => row.watched).map((row) => ({
				profileId: "uf-p1",
				mediaFileId: `file-${row.id}`,
				position: 100,
				duration: 100,
				completed: true,
			})),
		);
	}

	test("puts the viewer's unwatched titles first and keeps the title order inside each side", async () => {
		await seedUnwatchedFirst();

		const page = await findPage({ limit: 10, unwatchedFirst: true, viewerProfileId: "uf-p1" });

		expect(page.data.map((row) => row.id)).toEqual(["uf-b", "uf-d", "uf-f", "uf-a", "uf-c", "uf-e"]);
	});

	test("pages the watched side after the unwatched rows run out", async () => {
		await seedUnwatchedFirst();
		const ids: string[] = [];
		for (const pageNumber of [1, 2, 3]) {
			const page = await findPage({ page: pageNumber, limit: 2, unwatchedFirst: true, viewerProfileId: "uf-p1" });
			ids.push(...page.data.map((row) => row.id));
		}

		// Page 3 starts after all three unwatched rows: a branch limited to `limit`
		// instead of offset+limit would have dropped the last watched pair.
		expect(ids).toEqual(["uf-b", "uf-d", "uf-f", "uf-a", "uf-c", "uf-e"]);
	});

	test("keeps the group prefix ahead of the unwatched partition", async () => {
		await seedUnwatchedFirst();

		const page = await findPage({ limit: 10, groupBy: "decade", unwatchedFirst: true, viewerProfileId: "uf-p1" });

		// Decades ascend and the unwatched title leads inside each: a UNION ALL
		// that ignored the group prefix would return every unwatched title first.
		expect(page.data.map((row) => row.id)).toEqual(["uf-b", "uf-a", "uf-d", "uf-c", "uf-f", "uf-e"]);
	});

	test("serves the partition from index-ordered branches instead of a temp B-tree", async () => {
		await seedUnwatchedFirst();
		const statements = await captureStatements(() => findPage({ limit: 2, unwatchedFirst: true, viewerProfileId: "uf-p1" }));

		const pageSql = statements.find((sql) => sql.includes('from "metadata"') && sql.toLowerCase().includes("union all"));
		if (!pageSql) throw new Error(`The unwatched-first page query was not captured:\n${statements.join("\n")}`);

		// One profile id and one branch limit per branch, then the page limit.
		const plan = explainQueryPlan(db.sqlite(), pageSql, ["uf-p1", 2, "uf-p1", 2, 2]);

		expect(plan).toContain("UNION ALL");
		expect(plan).toContain("USING INDEX metadata_title_key_id_latest_media_idx");
		expect(plan).not.toContain("TEMP B-TREE");
	});
});
