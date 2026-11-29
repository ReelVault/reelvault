import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { write } from "bun";
import { SubtitleContentCache } from "./subtitle-content.cache";

const caches: SubtitleContentCache[] = [];

afterEach(() => {
	for (const cache of caches.splice(0)) {
		for (let index = 0; index < 300; index++) cache.invalidate(`sub-${index}`);
	}
});

async function contentAt(directory: string, name: string, body: string) {
	const path = join(directory, `${name}.vtt`);
	await write(path, body);

	return { contentType: "text/vtt", file: Bun.file(path) };
}

describe("subtitle content cache", () => {
	test("serves a repeated payload for the same revision from memory", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-subtitle-content-"));
		const cache = new SubtitleContentCache();
		caches.push(cache);
		const content = await contentAt(directory, "same", "WEBVTT\nfirst\n");
		let loads = 0;

		const load = () => {
			loads++;

			return Promise.resolve(content);
		};

		try {
			const first = await cache.getOrSet("sub-0", 100, load);
			const second = await cache.getOrSet("sub-0", 100, load);

			expect(await second.file.text()).toBe("WEBVTT\nfirst\n");
			expect(second.file).toBe(first.file);
			expect(loads).toBe(1);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	test("a new revision replaces the previous payload and invalidation drops the current one", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-subtitle-revision-"));
		const cache = new SubtitleContentCache();
		caches.push(cache);
		const first = await contentAt(directory, "first", "WEBVTT\nrevision-1\n");
		const second = await contentAt(directory, "second", "WEBVTT\nrevision-2\n");

		try {
			await cache.getOrSet("sub-1", 100, async () => first);
			await cache.getOrSet("sub-1", 200, async () => second);
			expect(await (await cache.getOrSet("sub-1", 200, async () => first)).file.text()).toBe("WEBVTT\nrevision-2\n");

			cache.invalidate("sub-1");
			expect(await (await cache.getOrSet("sub-1", 200, async () => first)).file.text()).toBe("WEBVTT\nrevision-1\n");
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	test("bounds the cache to 256 payload descriptors", async () => {
		const cache = new SubtitleContentCache();
		caches.push(cache);
		let loads = 0;
		const load = (index: number) => () => {
			loads++;

			return Promise.resolve({ contentType: "text/vtt", file: new Blob([`WEBVTT\n${index}-${loads}\n`]) });
		};

		for (let index = 0; index < 257; index++) await cache.getOrSet(`sub-${index}`, 100, load(index));

		expect(await (await cache.getOrSet("sub-256", 100, load(256))).file.text()).toBe("WEBVTT\n256-257\n");
		expect(await (await cache.getOrSet("sub-0", 100, load(0))).file.text()).toBe("WEBVTT\n0-258\n");
	});

	test("charges UTF-16 heap bytes and evicts the oldest payload at the byte cap", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-subtitle-budget-"));
		const cache = new SubtitleContentCache({ maxBytes: 180 });
		caches.push(cache);
		// Each file is 60 bytes on disk and 120 bytes on the heap; two do not fit in 180.
		const first = await contentAt(directory, "budget-first", "a".repeat(60));
		const second = await contentAt(directory, "budget-second", "b".repeat(60));

		try {
			await cache.getOrSet("budget-0", 1, async () => first);
			await cache.getOrSet("budget-1", 1, async () => second);

			const reloaded = await cache.getOrSet("budget-0", 1, async () => second);
			expect(await reloaded.file.text()).toBe("b".repeat(60));
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
});
