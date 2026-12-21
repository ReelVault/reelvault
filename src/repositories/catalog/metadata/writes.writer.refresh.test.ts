import { describe, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { findMetadataStatsDrift, getCatalogMetadataStats, rebuildMetadataStats } from "./metadata-stats.repository";
import { updateChangedValues } from "./writes.writer";

const db = useTestDatabase();
const STAMP_SECONDS = 1_700_000_000;

const providerValues = {
	title: "Dune",
	originalTitle: "Dune",
	overview: "A duke's son.",
	releaseDate: "2021-10-22",
	status: "Released",
	popularity: 100,
};

/** The stored row as the refresh loaded it: the inserted values plus the column defaults. */
const storedSnapshot = {
	title: "Dune",
	originalTitle: "Dune",
	overview: "A duke's son.",
	tagline: null,
	releaseDate: "2021-10-22",
	status: "Released",
	budget: null,
	revenue: null,
	popularity: 100,
	hasMissingTranslation: false,
};

const ADMIN_STAMP_SECONDS = STAMP_SECONDS + 10;

function adminEditOverview(overview: string): void {
	db.sqlite().prepare("UPDATE metadata SET overview = ?, updated_at = ? WHERE id = 'm-1'").run(overview, ADMIN_STAMP_SECONDS);
}

function adminEditTitle(title: string): void {
	db.sqlite().prepare("UPDATE metadata SET title = ?, updated_at = ? WHERE id = 'm-1'").run(title, ADMIN_STAMP_SECONDS);
}

async function insertTitle(): Promise<void> {
	const stamp = new Date(STAMP_SECONDS * 1_000);
	await db
		.client()
		.insert(schema.metadata)
		.values({ id: "m-1", stableKey: "m-1", type: "movie", ...providerValues, createdAt: stamp, updatedAt: stamp });
}

function stored(): { overview: string; title: string; popularity: number; updated_at: number } {
	return db.sqlite().query("SELECT title, overview, popularity, updated_at FROM metadata WHERE id = 'm-1'").get() as {
		overview: string;
		title: string;
		popularity: number;
		updated_at: number;
	};
}

function changesSoFar(): number {
	return (db.sqlite().query("SELECT total_changes() AS n").get() as { n: number }).n;
}

describe("updateChangedValues", () => {
	test("writes nothing when the provider sends what is stored", async () => {
		await insertTitle();
		const changesBefore = changesSoFar();

		const written = await updateChangedValues("m-1", providerValues);

		expect(written).toBe(false);
		expect(changesSoFar()).toBe(changesBefore);
		expect(stored().updated_at).toBe(STAMP_SECONDS);
	});

	test("rewrites a changed overview and stamps the row", async () => {
		await insertTitle();

		const written = await updateChangedValues("m-1", { ...providerValues, overview: "A duke's son on Arrakis." });

		expect(written).toBe(true);
		expect(stored()).toMatchObject({ title: "Dune", overview: "A duke's son on Arrakis.", popularity: 100 });
		expect(stored().updated_at).toBeGreaterThan(STAMP_SECONDS);
	});

	test("keeps a popularity that drifted under one percent and stores one that moved further", async () => {
		await insertTitle();

		expect(await updateChangedValues("m-1", { popularity: 100.5 })).toBe(false);
		expect(stored().popularity).toBe(100);

		expect(await updateChangedValues("m-1", { popularity: 103 })).toBe(true);
		expect(stored().popularity).toBe(103);
	});

	test("moves the missing-translation counter when the flag flips", async () => {
		await insertTitle();
		await rebuildMetadataStats();

		await updateChangedValues("m-1", { hasMissingTranslation: true });

		expect(await getCatalogMetadataStats()).toMatchObject({ totalCount: 1, missingTranslationCount: 1 });
		expect(await findMetadataStatsDrift()).toMatchObject({ count: 0 });
	});

	test("reports false for a title that does not exist", async () => {
		expect(await updateChangedValues("missing", providerValues)).toBe(false);
	});

	test("keeps an admin overview edit made after the snapshot when provider values match that snapshot", async () => {
		await insertTitle();
		adminEditOverview("Admin overview");

		const written = await updateChangedValues("m-1", providerValues, storedSnapshot);

		expect(written).toBe(false);
		expect(stored().overview).toBe("Admin overview");
		expect(stored().updated_at).toBe(ADMIN_STAMP_SECONDS);
	});

	test("leaves the row untouched when an admin edit already carries the provider's new overview", async () => {
		await insertTitle();
		adminEditOverview("A duke's son on Arrakis.");

		const written = await updateChangedValues("m-1", { ...providerValues, overview: "A duke's son on Arrakis." }, storedSnapshot);

		expect(written).toBe(false);
		expect(stored().overview).toBe("A duke's son on Arrakis.");
		expect(stored().updated_at).toBe(ADMIN_STAMP_SECONDS);
	});

	test("restores the provider title alongside a changed overview when an admin renamed the title after the snapshot", async () => {
		await insertTitle();
		adminEditTitle("Admin title");

		const written = await updateChangedValues("m-1", { ...providerValues, overview: "A duke's son on Arrakis." }, storedSnapshot);

		expect(written).toBe(true);
		expect(stored().title).toBe("Dune");
		expect(stored().overview).toBe("A duke's son on Arrakis.");
		expect(stored().updated_at).toBeGreaterThan(ADMIN_STAMP_SECONDS);
	});

	test("reports false for a missing title when the provider values differ from the snapshot", async () => {
		expect(await updateChangedValues("missing", { overview: "Other overview" }, storedSnapshot)).toBe(false);
	});
});
