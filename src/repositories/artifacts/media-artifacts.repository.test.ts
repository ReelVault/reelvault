import { beforeEach, describe, expect, test } from "bun:test";

import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { mediaArtifactsRepository } from "./media-artifacts.repository";

// Covers updateStorage, the storage-identity rewrite behind the trickplay
// storage migration. Foreign keys are off for the file so artifacts can be
// seeded without parent media-file rows (same pattern as the provider-sync
// bulk-update suite). Rows are seeded with a fixed old updated_at so the
// stamping rule is observable exactly.
const { sqlite } = useTestDatabase();

const OLD_UPDATED_AT = 1_600_000_000;

beforeEach(() => {
	sqlite().run("PRAGMA foreign_keys = OFF");
});

function insertArtifact(id: string, storageKey: string, stableKey: string): void {
	sqlite().run(
		"INSERT INTO media_artifacts (id, stable_key, media_file_id, plugin_id, kind, content_type, storage_key, created_at, updated_at) VALUES (?, ?, 'mf-1', 'core', 'trickplay', 'image/webp', ?, ?, ?)",
		[id, stableKey, storageKey, OLD_UPDATED_AT, OLD_UPDATED_AT],
	);
}

function readArtifacts() {
	return sqlite()
		.query<{ id: string; storage_key: string; stable_key: string; updated_at: number }, []>(
			"SELECT id, storage_key, stable_key, updated_at FROM media_artifacts ORDER BY id",
		)
		.all();
}

interface FingerprintRow {
	readonly id: string;
	readonly mediaFileId: string;
	readonly pluginId: string;
	readonly kind: string;
	readonly storageKey: string;
	readonly updatedAt: number;
}

function insertFingerprintRow(row: FingerprintRow): void {
	sqlite().run(
		"INSERT INTO media_artifacts (id, stable_key, media_file_id, plugin_id, kind, content_type, storage_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'image/webp', ?, ?, ?)",
		[row.id, `stable-${row.id}`, row.mediaFileId, row.pluginId, row.kind, row.storageKey, row.updatedAt, row.updatedAt],
	);
}

describe("mediaArtifactsRepository.fingerprintByPluginIdAndKind", () => {
	test("sums only the rows of the named owner and kind", async () => {
		insertFingerprintRow({ id: "a", mediaFileId: "mf-1", pluginId: "core", kind: "trickplay", storageKey: "k1", updatedAt: 100 });
		insertFingerprintRow({ id: "b", mediaFileId: "mf-1", pluginId: "core", kind: "trickplay", storageKey: "k22", updatedAt: 300 });
		insertFingerprintRow({ id: "c", mediaFileId: "mf-2", pluginId: "core", kind: "trickplay", storageKey: "k333", updatedAt: 200 });
		insertFingerprintRow({ id: "d", mediaFileId: "mf-2", pluginId: "core", kind: "chapters", storageKey: "k4444", updatedAt: 999 });
		insertFingerprintRow({ id: "e", mediaFileId: "mf-3", pluginId: "other", kind: "trickplay", storageKey: "k55555", updatedAt: 888 });

		expect(await mediaArtifactsRepository.fingerprintByPluginIdAndKind("core", "trickplay")).toEqual({
			count: 3,
			mediaFiles: 2,
			storageKeyBytes: 9,
			latestUpdatedAt: 300,
		});
	});

	test("answers zeros when the owner and kind hold no artifacts", async () => {
		expect(await mediaArtifactsRepository.fingerprintByPluginIdAndKind("core", "trickplay")).toEqual({
			count: 0,
			mediaFiles: 0,
			storageKeyBytes: 0,
			latestUpdatedAt: 0,
		});
	});
});

describe("mediaArtifactsRepository.updateStorage", () => {
	test("assigns each artifact its new storage and stable keys", async () => {
		insertArtifact("artifact-a", "old/storage-a.webp", "old-stable-a");
		insertArtifact("artifact-b", "old/storage-b.webp", "old-stable-b");
		insertArtifact("artifact-c", "old/storage-c.webp", "old-stable-c");

		await mediaArtifactsRepository.updateStorage([
			{ id: "artifact-a", storageKey: "trickplay/global/aa/storage-a.webp", stableKey: "new-stable-a" },
			{ id: "artifact-b", storageKey: "trickplay/global/bb/storage-b.webp", stableKey: "new-stable-b" },
			{ id: "artifact-c", storageKey: "trickplay/global/cc/storage-c.webp", stableKey: "new-stable-c" },
		]);

		const rows = readArtifacts();
		expect(rows.map((row) => ({ id: row.id, storageKey: row.storage_key, stableKey: row.stable_key }))).toEqual([
			{ id: "artifact-a", storageKey: "trickplay/global/aa/storage-a.webp", stableKey: "new-stable-a" },
			{ id: "artifact-b", storageKey: "trickplay/global/bb/storage-b.webp", stableKey: "new-stable-b" },
			{ id: "artifact-c", storageKey: "trickplay/global/cc/storage-c.webp", stableKey: "new-stable-c" },
		]);
	});

	test("stamps updated_at on rewritten rows and leaves untouched rows alone", async () => {
		insertArtifact("artifact-a", "old/storage-a.webp", "old-stable-a");
		insertArtifact("artifact-b", "old/storage-b.webp", "old-stable-b");

		await mediaArtifactsRepository.updateStorage([
			{ id: "artifact-a", storageKey: "trickplay/global/aa/storage-a.webp", stableKey: "new-stable-a" },
		]);

		const rows = readArtifacts();
		const rewritten = rows.find((row) => row.id === "artifact-a");
		const untouched = rows.find((row) => row.id === "artifact-b");
		expect(rewritten?.updated_at).toBeGreaterThan(OLD_UPDATED_AT);
		expect(untouched?.updated_at).toBe(OLD_UPDATED_AT);
		expect(untouched?.storage_key).toBe("old/storage-b.webp");
		expect(untouched?.stable_key).toBe("old-stable-b");
	});

	test("rewrites every row when the batch spans chunk boundaries", async () => {
		for (let i = 0; i <= 2000; i++) {
			insertArtifact(`artifact-${i}`, `old/storage-${i}.webp`, `old-stable-${i}`);
		}

		await mediaArtifactsRepository.updateStorage(
			Array.from({ length: 2001 }, (_, i) => ({
				id: `artifact-${i}`,
				storageKey: `trickplay/global/ab/storage-${i}.webp`,
				stableKey: `new-stable-${i}`,
			})),
		);

		const rows = readArtifacts();
		expect(rows.length).toBe(2001);
		expect(rows.every((row) => row.updated_at > OLD_UPDATED_AT)).toBe(true);
		const byId = new Map(rows.map((row) => [row.id, row]));
		expect(byId.get("artifact-0")?.storage_key).toBe("trickplay/global/ab/storage-0.webp");
		expect(byId.get("artifact-1999")?.stable_key).toBe("new-stable-1999");
		expect(byId.get("artifact-2000")?.storage_key).toBe("trickplay/global/ab/storage-2000.webp");
		expect(byId.get("artifact-2000")?.stable_key).toBe("new-stable-2000");
	});
});
