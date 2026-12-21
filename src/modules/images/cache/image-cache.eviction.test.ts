import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { write } from "bun";

import { clearImageVariantCache, getCachedImageVariant, rememberImageVariant } from "@/modules/images/image-variant.cache";
import { deleteFile, getFileStats } from "@/utils/filesystem/file.utils";

import { ImageCacheEviction } from "./image-cache.eviction";

const CACHE_DIR = "/images/.cache";

interface Harness {
	eviction: ImageCacheEviction;
	entries: Map<string, { mtimeMs: number }>;
	deleted: string[];
	/** Listed in the directory, but without stats. */
	unreadable: Set<string>;
}

function createHarness(maxEntries = 5_000): Harness {
	const entries = new Map<string, { mtimeMs: number }>();
	const deleted: string[] = [];
	const unreadable = new Set<string>();
	const eviction = new ImageCacheEviction({
		listDirectory: async () => [...entries.keys(), ...unreadable].map((path) => basename(path)),
		getStats: async (path) => (unreadable.has(path) ? null : (entries.get(path) ?? null)),
		deleteFile: (path) => {
			deleted.push(path);
			entries.delete(path);
			unreadable.delete(path);

			return Promise.resolve(true);
		},
		getIoConcurrency: () => 4,
		getMaxEntries: () => maxEntries,
	});

	return { eviction, entries, deleted, unreadable };
}

function fillEntries(entries: Map<string, { mtimeMs: number }>, count: number, firstMtimeMs: number): void {
	for (let index = 0; index < count; index++) {
		entries.set(`${CACHE_DIR}/entry-${index}.webp`, { mtimeMs: firstMtimeMs + index });
	}
}

async function sweepDue(eviction: ImageCacheEviction, cacheDir = CACHE_DIR): Promise<void> {
	for (let writes = 0; writes < 500; writes++) await eviction.evictIfDue(cacheDir);
}

/** A real cache directory whose files are actually deleted, so a descriptor cannot outlive its file. */
function createRealEviction(maxEntries: number): ImageCacheEviction {
	return new ImageCacheEviction({
		listDirectory: (path) => readdir(path),
		getStats: (path) => getFileStats(path),
		deleteFile: (path) => deleteFile(path),
		getIoConcurrency: () => 4,
		getMaxEntries: () => maxEntries,
	});
}

async function seedVariantFile(directory: string, name: string, mtimeSeconds: number): Promise<string> {
	const path = join(directory, name);
	await write(path, new Uint8Array(16));
	const stamp = new Date(mtimeSeconds * 1_000);
	await utimes(path, stamp, stamp);
	rememberImageVariant(basename(path), path, "image/webp");

	return path;
}

describe("ImageCacheEviction", () => {
	test("does not scan the directory before the recheck interval elapses", async () => {
		const entries = new Map<string, { mtimeMs: number }>();
		let scans = 0;
		const eviction = new ImageCacheEviction({
			listDirectory: () => {
				scans++;

				return Promise.resolve([...entries.keys()]);
			},
			getStats: () => Promise.resolve(null),
			deleteFile: () => Promise.resolve(true),
			getIoConcurrency: () => 4,
			getMaxEntries: () => 5_000,
		});

		for (let writes = 1; writes < 500; writes++) await eviction.evictIfDue(CACHE_DIR);

		expect(scans).toBe(0);
	});

	test("keeps every entry while the directory is at the cap", async () => {
		const harness = createHarness();
		fillEntries(harness.entries, 5_000, 1);

		await sweepDue(harness.eviction);

		expect(harness.deleted).toEqual([]);
		expect(harness.entries.size).toBe(5_000);
	});

	test("evicts down to the injected RAM-scaled cap", async () => {
		const harness = createHarness(1_000);
		fillEntries(harness.entries, 1_010, 1);

		await sweepDue(harness.eviction);

		expect(harness.deleted).toHaveLength(10);
		expect(harness.entries.size).toBe(1_000);
	});

	test("evicts the oldest entries beyond the cap and keeps the newest ones", async () => {
		const harness = createHarness();
		fillEntries(harness.entries, 5_020, 1);

		await sweepDue(harness.eviction);

		expect(harness.entries.size).toBe(5_000);
		for (let index = 0; index < 20; index++) expect(harness.entries.has(`${CACHE_DIR}/entry-${index}.webp`)).toBeFalse();

		expect(harness.entries.has(`${CACHE_DIR}/entry-20.webp`)).toBeTrue();
		expect(harness.deleted).toHaveLength(20);
	});

	test("treats an entry without stats as older than a real entry with a low mtime", async () => {
		const harness = createHarness();
		fillEntries(harness.entries, 4_999, 10);
		harness.entries.set(`${CACHE_DIR}/older-real.webp`, { mtimeMs: 1 });
		const unreadableFile = `${CACHE_DIR}/unreadable.webp`;
		harness.unreadable.add(unreadableFile);

		await sweepDue(harness.eviction);

		expect(harness.deleted).toEqual([unreadableFile]);
		expect(harness.entries.size).toBe(5_000);
	});

	test("keeps every entry when the directory is well below the cap", async () => {
		const harness = createHarness();
		fillEntries(harness.entries, 3, 1);

		await sweepDue(harness.eviction);

		expect(harness.deleted).toEqual([]);
		expect(harness.entries.size).toBe(3);
	});

	test("resets the write counter after a sweep so the next scan waits again", async () => {
		const harness = createHarness();
		fillEntries(harness.entries, 5_001, 1);

		await sweepDue(harness.eviction);
		expect(harness.deleted).toHaveLength(1);

		await harness.eviction.evictIfDue(CACHE_DIR);
		expect(harness.deleted).toHaveLength(1);
	});
});

describe("ImageCacheEviction steady-state eviction", () => {
	test("keeps a rewritten file and evicts the next oldest one instead", async () => {
		const harness = createHarness();
		fillEntries(harness.entries, 5_000, 1);

		// First sweep reconciles the directory and seeds the write order.
		await sweepDue(harness.eviction);
		expect(harness.deleted).toEqual([]);

		// The oldest file is written again, then a new file pushes the tracked
		// set past the cap.
		harness.eviction.recordWrite(CACHE_DIR, "entry-0.webp");
		harness.eviction.recordWrite(CACHE_DIR, "entry-5000.webp");
		harness.entries.set(`${CACHE_DIR}/entry-5000.webp`, { mtimeMs: 2 });

		await sweepDue(harness.eviction);

		expect(harness.deleted).toEqual([`${CACHE_DIR}/entry-1.webp`]);
		expect(harness.entries.has(`${CACHE_DIR}/entry-0.webp`)).toBeTrue();
	});

	test("steady-state sweeps evict by tracked write order without filesystem stats", async () => {
		let statCalls = 0;
		const entries = new Map<string, { mtimeMs: number }>();
		const eviction = new ImageCacheEviction({
			listDirectory: () => Promise.resolve([...entries.keys()].map((path) => basename(path))),
			getStats: (path) => {
				statCalls++;
				return Promise.resolve(entries.get(path) ?? null);
			},
			deleteFile: (path) => {
				entries.delete(path);

				return Promise.resolve(true);
			},
			getIoConcurrency: () => 4,
			getMaxEntries: () => 5_000,
		});

		fillEntries(entries, 5_001, 1);
		// First sweep reconciles all 5,001 pre-existing files (one stat each).
		for (let writes = 0; writes < 500; writes++) await eviction.evictIfDue(CACHE_DIR);
		expect(statCalls).toBe(5_001);
		expect(entries.size).toBe(5_000);

		statCalls = 0;
		for (let writes = 0; writes < 500; writes++) {
			eviction.recordWrite(CACHE_DIR, `new-${writes}.webp`);
			entries.set(`${CACHE_DIR}/new-${writes}.webp`, { mtimeMs: 1_000_000 + writes });
			await eviction.evictIfDue(CACHE_DIR);
		}

		expect(statCalls).toBe(0);
		expect(entries.size).toBe(5_000);
	});
});

describe("ImageCacheEviction first sweep", () => {
	test("evicts a file written while the first sweep was listing the directory", async () => {
		const entries = new Map<string, { mtimeMs: number }>();
		fillEntries(entries, 5_000, 1);
		const lateWrite = `${CACHE_DIR}/late.webp`;
		const deleted: string[] = [];
		const eviction = new ImageCacheEviction({
			listDirectory: () => {
				const names = [...entries.keys()].map((path) => basename(path));
				// The write lands after the listing has run, so the first sweep does not see it on disk.
				eviction.recordWrite(CACHE_DIR, "late.webp");
				entries.set(lateWrite, { mtimeMs: 10_000_000 });

				return Promise.resolve(names);
			},
			getStats: (path) => Promise.resolve(entries.get(path) ?? null),
			deleteFile: (path) => {
				deleted.push(path);
				entries.delete(path);

				return Promise.resolve(true);
			},
			getIoConcurrency: () => 4,
			getMaxEntries: () => 5_000,
		});

		for (let batch = 0; batch < 30 && !deleted.includes(lateWrite); batch++) {
			for (let writes = 0; writes < 500; writes++) {
				const name = `new-${batch}-${writes}.webp`;
				eviction.recordWrite(CACHE_DIR, name);
				entries.set(`${CACHE_DIR}/${name}`, { mtimeMs: 20_000_000 + batch * 500 + writes });
				await eviction.evictIfDue(CACHE_DIR);
			}
		}

		expect(deleted).toContain(lateWrite);
		expect(entries.size).toBe(5_000);
	});
});

describe("ImageCacheEviction descriptor invalidation", () => {
	test("drops the descriptor of the file a reconcile deletes and keeps the surviving one", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-image-eviction-"));
		try {
			const oldest = await seedVariantFile(directory, "img-old_384_0_60_v1.webp", 1);
			const newest = await seedVariantFile(directory, "img-new_384_0_60_v1.webp", 2);
			const eviction = createRealEviction(1);

			await sweepDue(eviction, directory);

			expect(await Bun.file(oldest).exists()).toBeFalse();
			expect(getCachedImageVariant(basename(oldest))).toBeUndefined();
			expect(await Bun.file(newest).exists()).toBeTrue();
			expect(getCachedImageVariant(basename(newest))?.byteLength).toBe(16);
		} finally {
			clearImageVariantCache();
			await rm(directory, { recursive: true, force: true });
		}
	});

	test("drops the descriptor of the file a steady-state sweep deletes", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-image-eviction-"));
		try {
			const first = await seedVariantFile(directory, "img-first_384_0_60_v1.webp", 1);
			const second = await seedVariantFile(directory, "img-second_384_0_60_v1.webp", 2);
			const eviction = createRealEviction(2);
			// The first sweep reconciles the directory and seeds the write order; both files fit.
			await sweepDue(eviction, directory);
			expect(await Bun.file(first).exists()).toBeTrue();

			const third = await seedVariantFile(directory, "img-third_384_0_60_v1.webp", 3);
			eviction.recordWrite(directory, basename(third));
			await sweepDue(eviction, directory);

			expect(await Bun.file(first).exists()).toBeFalse();
			expect(getCachedImageVariant(basename(first))).toBeUndefined();
			expect(getCachedImageVariant(basename(second))?.byteLength).toBe(16);
			expect(getCachedImageVariant(basename(third))?.byteLength).toBe(16);
		} finally {
			clearImageVariantCache();
			await rm(directory, { recursive: true, force: true });
		}
	});
});
