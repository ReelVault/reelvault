import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIGRATIONS_DIR } from "@/integrations/drizzle-orm/constants/migrations.constants";
import { DatabaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { backfillHasPoster, findHasPosterDrift, refreshHasPoster } from "./poster-presence.writer";

const db = useTestDatabase();

async function insertMetadata(ids: readonly string[]): Promise<void> {
	await db
		.client()
		.insert(schema.metadata)
		.values(ids.map((id) => ({ id, stableKey: id, title: id, type: "movie" as const, releaseDate: "2020-01-01" })));
}

async function insertArtwork(metadataId: string, imageId: string, imageType: "poster" | "backdrop"): Promise<void> {
	await db
		.client()
		.insert(schema.images)
		.values({ id: imageId, stableKey: imageId, localPath: `/images/${imageId}`, contentType: "image/jpeg" });
	await db.client().insert(schema.metadataImages).values({ metadataId, imageId, imageType });
}

function storedHasPoster(metadataId: string): number | null {
	const row = db.sqlite().query("SELECT has_poster AS value FROM metadata WHERE id = ?").get(metadataId) as
		| { value: number | null }
		| undefined;

	return row?.value ?? null;
}

describe("refreshHasPoster", () => {
	test("sets the flag when a poster is attached and clears it when the last poster is removed", async () => {
		await insertMetadata(["m-1"]);
		await insertArtwork("m-1", "img-1", "poster");

		await refreshHasPoster(["m-1"]);
		expect(storedHasPoster("m-1")).toBe(1);

		await db.client().delete(schema.metadataImages);
		await refreshHasPoster(["m-1"]);
		expect(storedHasPoster("m-1")).toBe(0);
	});

	test("leaves the flag clear when only a backdrop is attached", async () => {
		await insertMetadata(["m-1"]);
		await insertArtwork("m-1", "img-1", "backdrop");

		await refreshHasPoster(["m-1"]);

		expect(storedHasPoster("m-1")).toBe(0);
	});
});

describe("backfillHasPoster", () => {
	test("fills titles with posters and corrects stale flags without touching the rest", async () => {
		await insertMetadata(["m-with", "m-without", "m-stale"]);
		await insertArtwork("m-with", "img-1", "poster");
		await db.sqlite().run("UPDATE metadata SET has_poster = 1 WHERE id = 'm-stale'");

		await backfillHasPoster();

		expect(storedHasPoster("m-with")).toBe(1);
		expect(storedHasPoster("m-without")).toBe(0);
		expect(storedHasPoster("m-stale")).toBe(0);
	});

	test("skips the UPDATE statement when every flag matches its poster rows", async () => {
		await insertMetadata(["m-with", "m-without"]);
		await insertArtwork("m-with", "img-1", "poster");
		await backfillHasPoster();

		const sqlite = db.sqlite();
		const originalQuery = sqlite.query.bind(sqlite);
		const queries = stubMethod(sqlite, "query", (sql: string) => originalQuery(sql));
		try {
			await backfillHasPoster();
		} finally {
			queries.restore();
		}

		expect(queries.calls.filter(([sql]) => String(sql).toLowerCase().startsWith("update"))).toEqual([]);
	});

	test("repairs a title whose flag drifted after a clean boot", async () => {
		await insertMetadata(["m-with", "m-stale"]);
		await insertArtwork("m-with", "img-1", "poster");
		await backfillHasPoster();
		await db.sqlite().run("UPDATE metadata SET has_poster = 1 WHERE id = 'm-stale'");

		await backfillHasPoster();

		expect(storedHasPoster("m-with")).toBe(1);
		expect(storedHasPoster("m-stale")).toBe(0);
	});
});

describe("findHasPosterDrift", () => {
	test("reports only titles whose flag disagrees with their poster rows", async () => {
		await insertMetadata(["m-wrong", "m-right"]);
		await insertArtwork("m-wrong", "img-1", "poster");

		const drift = await findHasPosterDrift();

		expect(drift).toEqual({ count: 1, ids: ["m-wrong"] });
	});

	test("reports clean once the flags are refreshed", async () => {
		await insertMetadata(["m-1"]);
		await insertArtwork("m-1", "img-1", "poster");
		await refreshHasPoster(["m-1"]);

		const drift = await findHasPosterDrift();

		expect(drift).toEqual({ count: 0, ids: [] });
	});
});

describe("1.4.0 hasPoster migration", () => {
	test("adds the column with a false default and the boot backfill fills older titles", async () => {
		const root = mkdtempSync(join(tmpdir(), "rv-poster-migrate-"));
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
				"INSERT INTO images (id, stable_key, local_path, content_type, created_at, updated_at) VALUES ('img-1', 'img-1', '/images/img-1', 'image/jpeg', 1, 1)",
			);
			factory.sqlite.run("INSERT INTO metadata_images (metadata_id, image_id, image_type) VALUES ('m-with', 'img-1', 'poster')");

			factory.migrate(MIGRATIONS_DIR);
			const legacy = factory.sqlite.query("SELECT has_poster AS value FROM metadata WHERE id = 'm-with'").get() as { value: number };
			expect(legacy.value).toBe(0);

			await backfillHasPoster(factory.getClient());

			const upgraded = factory.sqlite.query("SELECT id, has_poster AS value FROM metadata ORDER BY id").all() as Array<{
				id: string;
				value: number;
			}>;
			expect(upgraded).toEqual([
				{ id: "m-with", value: 1 },
				{ id: "m-without", value: 0 },
			]);
		} finally {
			factory.shutdown();
			removeTreeSync(root);
		}
	});
});
