import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { file as bunFile, write } from "bun";

import { SystemResourcesService } from "@/config/system-resources.service";
import { MIB } from "@/utils/bytes/bytes.utils";

import {
	clearImageVariantCache,
	createImageVariantCache,
	forgetImageVariant,
	getCachedImageVariant,
	imageVariantCacheBudget,
	imageVariantEtag,
	invalidateImageVariants,
	rememberImageVariant,
} from "./image-variant.cache";

const usedIds: string[] = [];

afterEach(() => {
	for (const id of usedIds) invalidateImageVariants(id);
	usedIds.length = 0;
});

async function variantFile(id: string): Promise<{ path: string; key: string }> {
	usedIds.push(id);
	const directory = await mkdtemp(join(tmpdir(), `reelvault-variant-cache-${id}-`));

	return { path: join(directory, `${id}.webp`), key: `${id}_384_0_60_v1.webp` };
}

describe("image variant response cache", () => {
	test("derives a content-addressed strong validator from the variant key", () => {
		expect(imageVariantEtag("img-1_384_0_60_v1.webp")).toBe('"f513b7be9161bdfbcb84215a1792de31"');
		expect(imageVariantEtag("img-1_384_0_60_v2.webp")).toBe('"e29b1440f21004427e387960eb7d59c5"');
	});

	test("serves a repeated variant from the descriptor without re-stating the file", async () => {
		const { path, key } = await variantFile("img-repeat");
		await write(path, new Uint8Array(1_024));

		const first = rememberImageVariant(key, path, "image/webp");
		const second = getCachedImageVariant(key);

		expect(second?.etag).toBe('"22ae4904bf1b161c090186c899b581b1"');
		expect(second?.file).toBe(first.file);
		expect(second?.byteLength).toBe(1_024);
		await rm(join(path, ".."), { recursive: true, force: true });
	});

	test("invalidation drops every cached variant of one image", async () => {
		const { path, key } = await variantFile("img-invalidate");
		await write(path, new Uint8Array(16));
		rememberImageVariant(key, path, "image/webp");
		expect(getCachedImageVariant(key)?.byteLength).toBe(16);

		invalidateImageVariants("img-invalidate");

		expect(getCachedImageVariant(key)).toBeUndefined();
		await rm(join(path, ".."), { recursive: true, force: true });
	});

	test("forgets one variant's descriptor and keeps a different image cached", async () => {
		const forgotten = await variantFile("img-forget");
		const survivor = await variantFile("img-forget-other");
		await write(forgotten.path, new Uint8Array(16));
		await write(survivor.path, new Uint8Array(32));
		rememberImageVariant(forgotten.key, forgotten.path, "image/webp");
		rememberImageVariant(survivor.key, survivor.path, "image/webp");

		forgetImageVariant(forgotten.key);

		expect(getCachedImageVariant(forgotten.key)).toBeUndefined();
		expect(getCachedImageVariant(survivor.key)?.byteLength).toBe(32);
		await rm(join(forgotten.path, ".."), { recursive: true, force: true });
		await rm(join(survivor.path, ".."), { recursive: true, force: true });
	});

	test("clearing the cache drops every image's descriptor", async () => {
		const first = await variantFile("img-clear-first");
		const second = await variantFile("img-clear-second");
		await write(first.path, new Uint8Array(8));
		await write(second.path, new Uint8Array(8));
		rememberImageVariant(first.key, first.path, "image/webp");
		rememberImageVariant(second.key, second.path, "image/webp");

		clearImageVariantCache();

		expect(getCachedImageVariant(first.key)).toBeUndefined();
		expect(getCachedImageVariant(second.key)).toBeUndefined();
		await rm(join(first.path, ".."), { recursive: true, force: true });
		await rm(join(second.path, ".."), { recursive: true, force: true });
	});

	test("scales the descriptor byte budget with installed memory", () => {
		const at1GiB = new SystemResourcesService({ totalMemoryKiB: () => 1 * 1_024 * 1_024 });
		const at2GiB = new SystemResourcesService({ totalMemoryKiB: () => 2 * 1_024 * 1_024 });
		const at8GiB = new SystemResourcesService({ totalMemoryKiB: () => 8 * 1_024 * 1_024 });

		expect(imageVariantCacheBudget(at1GiB)).toBe(12 * MIB);
		expect(imageVariantCacheBudget(at2GiB)).toBe(24 * MIB);
		expect(imageVariantCacheBudget(at8GiB)).toBe(96 * MIB);
	});

	test("evicts an older descriptor once the byte budget is spent", async () => {
		const { path } = await variantFile("img-byte-bound");
		await write(path, new Uint8Array(16));
		const cache = createImageVariantCache({ maxWeight: 20 });
		const descriptor = (byteLength: number) => ({
			file: bunFile(path),
			contentType: "image/webp",
			etag: '"fixed"',
			lastModifiedMs: 0,
			byteLength,
		});

		cache.set("first", descriptor(16));
		cache.set("second", descriptor(16));

		expect(cache.get("first")).toBeNull();
		expect(cache.get("second")?.byteLength).toBe(16);
	});

	test("bounds the descriptor cache to 512 variants", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-variant-bound-"));
		const content = new Uint8Array(1);
		for (let index = 0; index < 513; index++) {
			const id = `img-bound-${index}`;
			const path = join(directory, `${id}.webp`);
			await write(path, content);
			rememberImageVariant(`${id}_384_0_60_v1.webp`, path, "image/webp");
		}
		usedIds.push("img-bound-0");

		expect(getCachedImageVariant("img-bound-0_384_0_60_v1.webp")).toBeUndefined();
		expect(getCachedImageVariant("img-bound-512_384_0_60_v1.webp")?.byteLength).toBe(1);
		await rm(directory, { recursive: true, force: true });
	});
});
