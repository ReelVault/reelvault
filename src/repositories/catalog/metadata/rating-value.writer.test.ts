import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { desc, eq, gt } from "drizzle-orm";

import { MIGRATIONS_DIR } from "@/integrations/drizzle-orm/constants/migrations.constants";
import { DatabaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { backfillRatingValue, findRatingValueDrift, refreshRatingValue } from "./rating-value.writer";

const db = useTestDatabase();

async function insertTitle(id: string): Promise<void> {
	await db.client().insert(schema.metadata).values({ id, stableKey: id, title: id, type: "movie", releaseDate: "2020-01-01" });
}

async function insertRating(metadataId: string, source: string, value: number, maxValue: number, votes: number): Promise<void> {
	await db.client().insert(schema.metadataRatings).values({ metadataId, source, value, maxValue, votes });
}

async function storedRatingValue(metadataId: string): Promise<number | null> {
	const [row] = await db
		.client()
		.select({ value: schema.metadata.ratingValue })
		.from(schema.metadata)
		.where(eq(schema.metadata.id, metadataId));

	return row?.value ?? null;
}

describe("refreshRatingValue", () => {
	test("stores the most-voted rating normalized to a 0-10 scale", async () => {
		await insertTitle("m-1");
		await insertRating("m-1", "imdb", 8.5, 10, 100);
		await insertRating("m-1", "metacritic", 47, 100, 200);

		await refreshRatingValue(["m-1"]);

		expect(await storedRatingValue("m-1")).toBe(4.7);
	});

	test("breaks equal-vote ties by source and keeps a zero-vote rating as fallback", async () => {
		await insertTitle("m-tie");
		await insertRating("m-tie", "zsource", 9, 10, 10);
		await insertRating("m-tie", "asource", 7, 10, 10);
		await insertTitle("m-zero");
		await insertRating("m-zero", "sidecar", 7.5, 10, 0);

		await refreshRatingValue(["m-tie", "m-zero"]);

		const [tie, zero] = await Promise.all([storedRatingValue("m-tie"), storedRatingValue("m-zero")]);
		expect(tie).toBe(7);
		expect(zero).toBe(7.5);
	});

	test("recomputes when a rating is added, edited and removed", async () => {
		await insertTitle("m-1");
		await refreshRatingValue(["m-1"]);
		expect(await storedRatingValue("m-1")).toBeNull();

		await insertRating("m-1", "imdb", 8, 10, 1);
		await refreshRatingValue(["m-1"]);
		expect(await storedRatingValue("m-1")).toBe(8);

		await insertRating("m-1", "metacritic", 95, 100, 50);
		await refreshRatingValue(["m-1"]);
		expect(await storedRatingValue("m-1")).toBe(9.5);

		await db.client().update(schema.metadataRatings).set({ value: 60 }).where(eq(schema.metadataRatings.source, "metacritic"));
		await refreshRatingValue(["m-1"]);
		expect(await storedRatingValue("m-1")).toBe(6);

		await db.client().delete(schema.metadataRatings).where(eq(schema.metadataRatings.source, "metacritic"));
		await refreshRatingValue(["m-1"]);
		expect(await storedRatingValue("m-1")).toBe(8);
	});

	test("filters and sorts titles by the stored rating", async () => {
		await insertTitle("m-high");
		await insertTitle("m-mid");
		await insertTitle("m-low");
		await insertTitle("m-none");
		await insertRating("m-high", "imdb", 9.5, 10, 10);
		await insertRating("m-mid", "imdb", 7, 10, 10);
		await insertRating("m-low", "imdb", 4, 10, 10);
		await refreshRatingValue(["m-high", "m-mid", "m-low", "m-none"]);

		const rows = await db
			.client()
			.select({ id: schema.metadata.id, value: schema.metadata.ratingValue })
			.from(schema.metadata)
			.where(gt(schema.metadata.ratingValue, 5))
			.orderBy(desc(schema.metadata.ratingValue), schema.metadata.id);

		expect(rows).toEqual([
			{ id: "m-high", value: 9.5 },
			{ id: "m-mid", value: 7 },
		]);
	});
});

describe("backfillRatingValue", () => {
	test("skips the UPDATE statement when every stored value matches its ratings", async () => {
		await insertTitle("m-rated");
		await insertRating("m-rated", "imdb", 8, 10, 1);
		await backfillRatingValue();

		const sqlite = db.sqlite();
		const originalQuery = sqlite.query.bind(sqlite);
		const queries = stubMethod(sqlite, "query", (sql: string) => originalQuery(sql));
		try {
			await backfillRatingValue();
		} finally {
			queries.restore();
		}

		expect(queries.calls.filter(([sql]) => String(sql).toLowerCase().startsWith("update"))).toEqual([]);
	});

	test("repairs a title whose stored value drifted after a clean boot", async () => {
		await insertTitle("m-rated");
		await insertRating("m-rated", "imdb", 8, 10, 1);
		await backfillRatingValue();
		await db.sqlite().run("UPDATE metadata SET rating_value = 5 WHERE id = 'm-rated'");

		await backfillRatingValue();

		expect(await storedRatingValue("m-rated")).toBe(8);
	});

	test("corrects stale values, clears ratings that no longer exist and leaves the rest alone", async () => {
		await insertTitle("m-stale");
		await insertTitle("m-extra");
		await insertTitle("m-clean");
		await insertRating("m-stale", "imdb", 8.5, 10, 100);
		await refreshRatingValue(["m-clean"]);
		await db.client().insert(schema.metadataRatings).values({ metadataId: "m-clean", source: "imdb", value: 7, maxValue: 10, votes: 1 });
		await refreshRatingValue(["m-clean"]);
		await db.sqlite().run("UPDATE metadata SET rating_value = 4 WHERE id = 'm-stale'");
		await db.sqlite().run("UPDATE metadata SET rating_value = 6 WHERE id = 'm-extra'");

		const drift = await findRatingValueDrift();
		expect(drift).toEqual({ count: 2, ids: ["m-extra", "m-stale"] });

		await backfillRatingValue();

		const [stale, extra, clean] = await Promise.all([
			storedRatingValue("m-stale"),
			storedRatingValue("m-extra"),
			storedRatingValue("m-clean"),
		]);
		expect(stale).toBe(8.5);
		expect(extra).toBeNull();
		expect(clean).toBe(7);
		expect(await findRatingValueDrift()).toEqual({ count: 0, ids: [] });
	});
});

describe("findRatingValueDrift", () => {
	test("reports a title whose stored value disagrees with its rating rows", async () => {
		await insertTitle("m-wrong");
		await insertRating("m-wrong", "imdb", 8, 10, 1);
		await refreshRatingValue(["m-wrong"]);
		await db.sqlite().run("UPDATE metadata SET rating_value = 5 WHERE id = 'm-wrong'");

		expect(await findRatingValueDrift()).toEqual({ count: 1, ids: ["m-wrong"] });
	});
});

describe("1.4.0 ratingValue migration", () => {
	test("adds the column and index, then the boot backfill fills older titles", async () => {
		const root = mkdtempSync(join(tmpdir(), "rv-rating-migrate-"));
		const previous = join(root, "previous-migrations");
		cpSync(MIGRATIONS_DIR, previous, { recursive: true });
		const release = readdirSync(previous).find((entry) => entry.endsWith("_1.4.0_release"));
		if (!release) throw new Error("1.4.0_release migration folder not found");
		// A pre-1.4.0 database has none of the later release folders either:
		// applying 1.5.0/1.6.0 before 1.4.0 would run their statements against
		// objects 1.4.0 creates. The timestamp prefixes sort chronologically.
		for (const entry of readdirSync(previous)) {
			if (entry.endsWith("_release") && entry >= release) rmSync(join(previous, entry), { recursive: true });
		}

		const factory = new DatabaseFactory(join(root, "upgrade.sqlite"));
		try {
			factory.migrate(previous);
			for (const id of ["m-with", "m-without"]) {
				factory.sqlite.run(
					"INSERT INTO metadata (id, stable_key, title, type, release_date, created_at, updated_at) VALUES (?, ?, ?, 'movie', '2020-01-01', 1, 1)",
					[id, id, id],
				);
			}
			factory.sqlite.run(
				"INSERT INTO metadata_ratings (metadata_id, source, value, votes, max_value) VALUES ('m-with', 'metacritic', 47, 200, 100)",
			);

			factory.migrate(MIGRATIONS_DIR);
			const indexes = factory.sqlite
				.query("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
				.all("metadata_rating_value_id_idx");
			expect(indexes).toEqual([{ name: "metadata_rating_value_id_idx" }]);
			const legacy = factory.sqlite.query("SELECT rating_value AS value FROM metadata WHERE id = 'm-with'").get() as {
				value: number | null;
			};
			expect(legacy.value).toBeNull();

			await backfillRatingValue(factory.getClient());

			const upgraded = factory.sqlite.query("SELECT id, rating_value AS value FROM metadata ORDER BY id").all() as Array<{
				id: string;
				value: number | null;
			}>;
			expect(upgraded).toEqual([
				{ id: "m-with", value: 4.7 },
				{ id: "m-without", value: null },
			]);
		} finally {
			factory.shutdown();
			removeTreeSync(root);
		}
	});
});
