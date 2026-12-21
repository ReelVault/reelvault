import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MIGRATIONS_DIR } from "@/integrations/drizzle-orm/constants/migrations.constants";
import { DatabaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { titleSortKey } from "@/integrations/drizzle-orm/utils/title-sort-key.utils";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { backfillSortTitleKey, backfillTitleKey, findSortTitleKeyDrift, findTitleKeyDrift, refreshSortKeys } from "./sort-key.writer";

const db = useTestDatabase();

async function insertMetadata(id: string, title: string, sortTitle?: string): Promise<void> {
	await db.client().insert(schema.metadata).values({ id, stableKey: id, title, sortTitle, type: "movie", releaseDate: "2020-01-01" });
}

function storedKeys(metadataId: string): { titleKey: string | null; sortTitleKey: string | null } {
	const row = db
		.sqlite()
		.query("SELECT title_key AS titleKey, sort_title_key AS sortTitleKey FROM metadata WHERE id = ?")
		.get(metadataId) as { titleKey: string | null; sortTitleKey: string | null } | undefined;

	return { titleKey: row?.titleKey ?? null, sortTitleKey: row?.sortTitleKey ?? null };
}

describe("refreshSortKeys", () => {
	test("fills both keys from the title when no sort override is stored", async () => {
		await insertMetadata("m-1", "Łowca androidów");

		await refreshSortKeys(["m-1"]);

		expect(storedKeys("m-1")).toEqual({ titleKey: "lowca androidow", sortTitleKey: "lowca androidow" });
	});

	test("folds the sort override into the sort key and the title into the title key", async () => {
		await insertMetadata("m-1", "Żniwa", "Harvest Moon");

		await refreshSortKeys(["m-1"]);

		expect(storedKeys("m-1")).toEqual({ titleKey: "zniwa", sortTitleKey: "harvest moon" });
	});

	test("recomputes the keys after the title changes", async () => {
		await insertMetadata("m-1", "Sen");
		await refreshSortKeys(["m-1"]);
		await db.sqlite().run("UPDATE metadata SET title = 'Śnieg' WHERE id = 'm-1'");

		await refreshSortKeys(["m-1"]);

		expect(storedKeys("m-1")).toEqual({ titleKey: "snieg", sortTitleKey: "snieg" });
	});
});

describe("backfillTitleKey and backfillSortTitleKey", () => {
	test("fills missing keys and repairs stale ones without touching correct rows", async () => {
		await insertMetadata("m-missing", "Éclair");
		await insertMetadata("m-stale", "Ärger");
		await insertMetadata("m-ok", "Sen");
		await refreshSortKeys(["m-ok"]);
		await db.sqlite().run("UPDATE metadata SET title_key = 'wrong', sort_title_key = 'wrong' WHERE id = 'm-stale'");

		await backfillTitleKey();
		await backfillSortTitleKey();

		expect(storedKeys("m-missing")).toEqual({ titleKey: "eclair", sortTitleKey: "eclair" });
		expect(storedKeys("m-stale")).toEqual({ titleKey: "arger", sortTitleKey: "arger" });
		expect(storedKeys("m-ok")).toEqual({ titleKey: "sen", sortTitleKey: "sen" });
	});

	test("skips the UPDATE statement when every stored key matches its title", async () => {
		await insertMetadata("m-1", "Éclair");
		await backfillTitleKey();
		await backfillSortTitleKey();

		const sqlite = db.sqlite();
		const originalQuery = sqlite.query.bind(sqlite);
		const queries = stubMethod(sqlite, "query", (sql: string) => originalQuery(sql));
		try {
			await backfillTitleKey();
			await backfillSortTitleKey();
		} finally {
			queries.restore();
		}

		expect(queries.calls.filter(([sql]) => String(sql).toLowerCase().startsWith("update"))).toEqual([]);
	});
});

describe("findTitleKeyDrift and findSortTitleKeyDrift", () => {
	test("reports only titles whose stored keys disagree with their titles", async () => {
		await insertMetadata("m-wrong", "Straße");
		await insertMetadata("m-right", "Æon Flux");
		await refreshSortKeys(["m-right"]);
		await db.sqlite().run("UPDATE metadata SET title_key = 'wrong' WHERE id = 'm-wrong'");

		expect(await findTitleKeyDrift()).toEqual({ count: 1, ids: ["m-wrong"] });
		expect(await findSortTitleKeyDrift()).toEqual({ count: 1, ids: ["m-wrong"] });
	});

	test("reports clean once the keys are refreshed", async () => {
		await insertMetadata("m-1", "Œuvre", "Opus");

		await refreshSortKeys(["m-1"]);

		expect(await findTitleKeyDrift()).toEqual({ count: 0, ids: [] });
		expect(await findSortTitleKeyDrift()).toEqual({ count: 0, ids: [] });
		expect(storedKeys("m-1")).toEqual({ titleKey: "oeuvre", sortTitleKey: "opus" });
	});
});

describe("stored keys agree with the JavaScript key", () => {
	test("refresh stores titleSortKey(title) for every fold sample", async () => {
		const samples: ReadonlyArray<readonly [string, string]> = [
			["Café", "cafe"],
			["Naïve", "naive"],
			["Zürich", "zurich"],
			["Đakovo", "dakovo"],
			["Œdipe", "oedipe"],
			["Æther", "aether"],
			["Smörgåsbord", "smorgasbord"],
			["Łódź", "lodz"],
			["Gdańsk", "gdansk"],
			["București", "bucuresti"],
			["København", "kobenhavn"],
			["Ťažký", "tazky"],
			["Привет", "Привет"],
			["日本", "日本"],
			["", ""],
		];
		const ids: string[] = [];
		for (const [index, [title]] of samples.entries()) {
			const id = `m-${index}`;
			ids.push(id);
			await insertMetadata(id, title);
		}

		await refreshSortKeys(ids);

		for (const [index, [title, expected]] of samples.entries()) {
			const stored = storedKeys(`m-${index}`);
			expect({ title, stored: stored.titleKey, sortStored: stored.sortTitleKey, js: titleSortKey(title) }).toEqual({
				title,
				stored: expected,
				sortStored: expected,
				js: expected,
			});
		}
	});
});

describe("1.7.0 sort-key migration", () => {
	test("adds the columns and plain-column indexes, and the backfill fills older titles", async () => {
		const root = mkdtempSync(join(tmpdir(), "rv-sortkey-migrate-"));
		const previous = join(root, "previous-migrations");
		cpSync(MIGRATIONS_DIR, previous, { recursive: true });
		const release = readdirSync(previous).find((entry) => entry.endsWith("_1.7.0_release"));
		if (!release) throw new Error("1.7.0_release migration folder not found");
		// A pre-1.7.0 database has no 1.7.0 folder; the timestamp prefixes sort chronologically.
		for (const entry of readdirSync(previous)) {
			if (entry.endsWith("_release") && entry >= release) rmSync(join(previous, entry), { recursive: true });
		}

		const factory = new DatabaseFactory(join(root, "upgrade.sqlite"));
		try {
			factory.migrate(previous);
			factory.sqlite.run(
				"INSERT INTO metadata (id, stable_key, title, sort_title, type, release_date, created_at, updated_at) VALUES ('m-1', 'm-1', 'Żniwa', 'Harvest', 'movie', '2020-01-01', 1, 1)",
			);
			factory.sqlite.run(
				"INSERT INTO metadata (id, stable_key, title, type, release_date, created_at, updated_at) VALUES ('m-2', 'm-2', 'Łowca', 'movie', '2020-01-01', 1, 1)",
			);

			factory.migrate(MIGRATIONS_DIR);
			const legacy = factory.sqlite
				.query("SELECT title_key AS titleKey, sort_title_key AS sortTitleKey FROM metadata WHERE id = 'm-1'")
				.get() as { titleKey: string | null; sortTitleKey: string | null };
			expect(legacy).toEqual({ titleKey: null, sortTitleKey: null });

			const index = factory.sqlite
				.query("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'metadata_title_key_id_latest_media_idx'")
				.get() as { sql: string };
			expect(index.sql).toBe(
				"CREATE INDEX `metadata_title_key_id_latest_media_idx` ON `metadata` (`title_key`,`id`,`latest_media_created_at`)",
			);

			await backfillTitleKey(factory.getClient());
			await backfillSortTitleKey(factory.getClient());

			const upgraded = factory.sqlite
				.query("SELECT id, title_key AS titleKey, sort_title_key AS sortTitleKey FROM metadata ORDER BY id")
				.all() as Array<{ id: string; titleKey: string; sortTitleKey: string }>;
			expect(upgraded).toEqual([
				{ id: "m-1", titleKey: "zniwa", sortTitleKey: "harvest" },
				{ id: "m-2", titleKey: "lowca", sortTitleKey: "lowca" },
			]);
		} finally {
			factory.shutdown();
			removeTreeSync(root);
		}
	});
});
