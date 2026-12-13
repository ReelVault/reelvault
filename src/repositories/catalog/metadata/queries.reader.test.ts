import { beforeEach, describe, expect, test } from "bun:test";
import { asc, desc, eq, type SQL, type SQLWrapper } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { keysetExpressionRowValueWhere, type SortValueCursor } from "@/integrations/drizzle-orm/query/keyset/keyset-cursor.utils";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";
import { metadataQueryMap } from "@/repositories/catalog/metadata-filters.utils";
import { seededRandom } from "../../../../tests/helpers/random.helper";
import { insertMetadata } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import type { MetadataPage } from "./keyset-page.utils";
import { findPage } from "./queries.reader";
import { refreshSortKeys } from "./sort-key.writer";

const db = useTestDatabase();

// The count cache is process-wide; another file's page can seed the same signature.
beforeEach(clearCountCache);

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
