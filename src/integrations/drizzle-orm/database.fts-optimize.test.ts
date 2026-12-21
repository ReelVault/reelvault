import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { DatabaseFactory } from "./database.factory";
import { needsFtsOptimize } from "./fts-optimize.utils";

const root = mkdtempSync(join(tmpdir(), "reelvault-fts-optimize-"));
const factory = new DatabaseFactory(join(root, "fts.sqlite"), { totalMemoryKiB: 2 * 1_024 * 1_024 });
factory.migrate();

afterAll(() => {
	factory.shutdown();
	removeTreeSync(root);
});

describe("FTS optimize gate", () => {
	test("merges only when an index accumulated several segments", () => {
		const merged = { metadata_fts: 1, people_fts: 1, metadata_title_trigram: 1 };

		expect(needsFtsOptimize(merged)).toBe(false);
		expect(needsFtsOptimize({ ...merged, people_fts: 2 })).toBe(false);
		expect(needsFtsOptimize({ ...merged, people_fts: 3 })).toBe(true);
	});

	test("skips the daily merge statements on a fresh library", async () => {
		expect(factory.readFtsSegmentCounts()).toEqual({ metadata_fts: 0, people_fts: 0, metadata_title_trigram: 0 });
		expect(factory.shouldOptimizeFts()).toBe(false);
		expect(await factory.optimizeFts()).toBe(false);
	});

	test("keeps an explicit forced merge for the admin path", async () => {
		expect(await factory.optimizeFts({ force: true })).toBe(true);
	});
});
