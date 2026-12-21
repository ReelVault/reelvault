// awaits: sequential-file — search reads the catalog rows and ratings written during setup
import { afterEach, expect, spyOn, test } from "bun:test";

import { pluginOperationBus } from "@/system/extensions/plugin.operations";

import { clearPolicyState, insertPolicyProfiles, seedRatedTitles } from "../../../tests/helpers/kids-policy.fixture";
import { insertMetadata } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { searchUniversal } from "./universal-search.service";

const db = useTestDatabase();
const unsubscribes: Array<() => void> = [];

afterEach(() => {
	for (const unsubscribe of unsubscribes.splice(0)) unsubscribe();
	clearPolicyState();
});

const TITLE_COUNT = 30;

/** Thirty titles matching "matrix", alternating PG (allowed) and R. */
async function seedRatedMatrixTitles(): Promise<Set<string>> {
	const allowedIds = new Set<string>();
	const rows = Array.from({ length: TITLE_COUNT }, (_, index) => {
		const id = `matrix-${index}`;
		const allowed = index % 2 === 0;
		if (allowed) allowedIds.add(id);

		return {
			id,
			stableKey: id,
			title: `Matrix ${index.toString().padStart(2, "0")}`,
			type: "movie" as const,
			releaseDate: "2020-01-01",
			contentRating: allowed ? "PG" : "R",
		};
	});
	await insertMetadata(db.client(), rows);

	return allowedIds;
}

test("search hides an excluded title from a kids profile but leaves an adult page unchanged", async () => {
	await seedRatedTitles(db.client());
	const query = { q: "matrix", page: 1, limit: 24 };

	const kids = await searchUniversal(query, "profile-kids");
	const adult = await searchUniversal(query, "profile-adult");

	expect(kids.data.map((hit) => hit.id)).toEqual(["movie-g"]);
	expect(kids.total).toBe(1);
	expect(kids.totalPages).toBe(1);
	expect(adult.data.map((hit) => hit.id).toSorted()).toEqual(["movie-g", "movie-r"]);
	expect(adult.total).toBe(2);
});

test("asking for contentRating in fields cannot resurrect an excluded search hit", async () => {
	await seedRatedTitles(db.client());

	const query = { q: "matrix", fields: "id,title,contentRating", limit: 24 };
	const kids = await searchUniversal(query, "profile-kids");
	const adult = await searchUniversal(query, "profile-adult");

	expect(kids.data.map((hit) => hit.id)).toEqual(["movie-g"]);
	expect(Object.keys(kids.data[0] ?? {})).toEqual(["id", "title"]);
	expect(adult.data.map((hit) => hit.id).toSorted()).toEqual(["movie-g", "movie-r"]);
});

test("an explicit ceiling on a non-kids profile is honored by search", async () => {
	await seedRatedTitles(db.client());

	const capped = await searchUniversal({ q: "matrix", limit: 24 }, "profile-capped");
	const adult = await searchUniversal({ q: "matrix", limit: 24 }, "profile-adult");

	expect(capped.data.map((hit) => hit.id)).toEqual(["movie-g"]);
	expect(capped.total).toBe(1);
	expect(adult.data.map((hit) => hit.id).toSorted()).toEqual(["movie-g", "movie-r"]);
});

test("a restricted search filters before paging so excluded hits never take a slot", async () => {
	await insertPolicyProfiles(db.client());
	const allowedIds = await seedRatedMatrixTitles();

	const page = await searchUniversal({ q: "matrix", page: 1, limit: 5 }, "profile-kids");

	expect(page.total).toBe(15);
	expect(page.totalPages).toBe(3);
	expect(page.hasMore).toBeTrue();
	expect(page.data).toHaveLength(5);
	expect(page.data.every((hit) => allowedIds.has(hit.id))).toBeTrue();
});

test("a restricted repeat search pages the filtered union in one statement", async () => {
	await insertPolicyProfiles(db.client());
	await seedRatedMatrixTitles();
	const allSpy = spyOn(db.db(), "all");
	let searchStatements = 0;
	try {
		// The first search fills the named-branch cache (one small scan per
		// named entity kind); the repeat being measured pages from it.
		await searchUniversal({ q: "matrix", page: 1, limit: 5 }, "profile-kids");
		allSpy.mockClear();
		await searchUniversal({ q: "matrix", page: 1, limit: 5 }, "profile-kids");
		// The old restricted path ran one count probe and then one read-all, so two
		// paged reads; the filtered page is one.
		searchStatements = allSpy.mock.calls.length;
	} finally {
		allSpy.mockRestore();
	}

	expect(searchStatements).toBe(1);
});

test("a plugin hit above the ceiling is dropped and does not inflate the total", async () => {
	await seedRatedTitles(db.client());
	await insertMetadata(db.client(), {
		id: "allowed-other",
		stableKey: "allowed-other",
		title: "Other",
		type: "movie",
		releaseDate: "2020-01-01",
		contentRating: "G",
	});
	unsubscribes.push(
		pluginOperationBus.register({
			pluginId: "org.example.search-inject",
			id: "search.query",
			phase: "after",
			handler: (_input, output) => ({
				...output,
				data: [
					{ type: "movie", id: "movie-r", title: "Injected R" },
					{ type: "movie", id: "allowed-other", title: "Injected G" },
					...output.data,
				],
				total: (output.total ?? 0) + 2,
			}),
		}),
	);

	const page = await searchUniversal({ q: "matrix", limit: 24 }, "profile-kids");

	expect(page.data.map((hit) => hit.id)).toEqual(["allowed-other", "movie-g"]);
	expect(page.total).toBe(2);
	expect(page.totalPages).toBe(1);
});
