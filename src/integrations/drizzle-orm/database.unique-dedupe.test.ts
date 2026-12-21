import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { MIGRATIONS_DIR } from "./constants/migrations.constants";
import { DatabaseFactory } from "./database.factory";

const root = mkdtempSync(join(tmpdir(), "reelvault-playlist-dedupe-"));
const UNIQUE_INDEX_RELEASE = "1.6.0_release";

afterAll(() => removeTreeSync(root));

/** The real migrations up to, but not including, the release that adds the unique index. */
function migrationsBefore(release: string, name: string): string {
	const folder = join(root, name);
	mkdirSync(folder, { recursive: true });
	// Directory order is the filesystem's, not alphabetical: without the sort the
	// loop can hit the release first and copy nothing.
	for (const name of readdirSync(MIGRATIONS_DIR).toSorted()) {
		if (name.endsWith(release)) break;
		cpSync(join(MIGRATIONS_DIR, name), join(folder, name), { recursive: true });
	}

	return folder;
}

describe("1.6.0 playlist title uniqueness", () => {
	test("a database that already repeats a title in one playlist migrates and keeps the first position", () => {
		const folder = migrationsBefore(UNIQUE_INDEX_RELEASE, "before-playlists");
		const factory = new DatabaseFactory(join(root, "repeated.sqlite"));
		factory.migrate(folder);

		factory.sqlite.run("PRAGMA foreign_keys = OFF");
		factory.sqlite.run(
			"INSERT INTO playlists (id, profile_id, name, created_at, updated_at) VALUES ('playlist-1', 'profile-1', 'Mix', 0, 0)",
		);
		factory.sqlite.run(
			"INSERT INTO playlist_items (id, playlist_id, metadata_id, position, added_at) VALUES ('item-a', 'playlist-1', 'title-1', 0, 0), ('item-b', 'playlist-1', 'title-2', 1, 0), ('item-c', 'playlist-1', 'title-1', 2, 0)",
		);
		factory.sqlite.run("PRAGMA foreign_keys = ON");

		const release = readdirSync(MIGRATIONS_DIR).find((name) => name.endsWith(UNIQUE_INDEX_RELEASE));
		if (release === undefined) throw new Error("the 1.6.0 migration folder is missing");
		cpSync(join(MIGRATIONS_DIR, release), join(folder, release), { recursive: true });
		factory.migrate(folder);

		const rows = factory.sqlite.query("SELECT id FROM playlist_items ORDER BY position").all();
		factory.shutdown();

		expect(rows).toEqual([{ id: "item-a" }, { id: "item-b" }]);
	});
});

describe("1.6.0 active download uniqueness", () => {
	test("a database that already repeats an active download migrates and keeps the earliest active row", () => {
		const folder = migrationsBefore(UNIQUE_INDEX_RELEASE, "before-downloads");
		const factory = new DatabaseFactory(join(root, "repeated-downloads.sqlite"));
		factory.migrate(folder);

		factory.sqlite.run("PRAGMA foreign_keys = OFF");
		factory.sqlite.run(
			"INSERT INTO downloads (id, profile_id, media_file_id, quality, status, progress_percent, created_at, updated_at) VALUES " +
				"('dl-done', 'profile-1', 'file-1', '720p-mobile', 'completed', 100, 500, 500), " +
				"('dl-early', 'profile-1', 'file-1', '720p-mobile', 'pending', 0, 1000, 1000), " +
				"('dl-late', 'profile-1', 'file-1', '720p-mobile', 'processing', 10, 2000, 2000), " +
				"('dl-other-profile', 'profile-2', 'file-1', '720p-mobile', 'pending', 0, 3000, 3000), " +
				"('dl-other-quality', 'profile-3', 'file-1', 'original', 'pending', 0, 4000, 4000)",
		);
		factory.sqlite.run("PRAGMA foreign_keys = ON");

		const release = readdirSync(MIGRATIONS_DIR).find((name) => name.endsWith(UNIQUE_INDEX_RELEASE));
		if (release === undefined) throw new Error("the 1.6.0 migration folder is missing");
		cpSync(join(MIGRATIONS_DIR, release), join(folder, release), { recursive: true });
		factory.migrate(folder);

		const rows = factory.sqlite.query("SELECT id, status FROM downloads ORDER BY created_at").all();
		factory.shutdown();

		expect(rows).toEqual([
			{ id: "dl-done", status: "completed" },
			{ id: "dl-early", status: "pending" },
			{ id: "dl-late", status: "cancelled" },
			{ id: "dl-other-profile", status: "cancelled" },
			{ id: "dl-other-quality", status: "pending" },
		]);
	});
});
