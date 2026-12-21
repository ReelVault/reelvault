import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTree } from "@/utils/filesystem/directory.utils";
import { getFileStats } from "@/utils/filesystem/file.utils";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import {
	type ImageManifest,
	ImageManifestBatch,
	type ImageManifestEntry,
	MAX_IMAGE_MANIFEST_ENTRIES,
	parseImageManifest,
	readImageManifest,
	recordImageManifest,
	resolveImageManifestPath,
	writeImageManifest,
} from "./image-manifest.utils";

const OWNER = "owner-key";
const ENTRY: ImageManifestEntry = {
	imageType: "poster",
	stableKey: "v1:local:literal-stable",
	sourceHash: "9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a",
	localPath: "/images/posters/blob.webp",
	contentType: "image/webp",
	width: 320,
	height: 240,
	fileSize: 4,
};
const MANIFEST: ImageManifest = { version: 1, ownerStableKey: OWNER, entries: [ENTRY] };

// Literal batch-golden entries, captured from per-image recording before batching existed.
const S1_POSTER_ENTRY: ImageManifestEntry = {
	imageType: "poster",
	stableKey: "poster-key-1",
	sourceHash: "hash-poster-1",
	localPath: "/images/posters/poster-key-1.webp",
	contentType: "image/webp",
	width: 320,
	height: 480,
	fileSize: 111,
};
const THUMB_ENTRY: ImageManifestEntry = {
	imageType: "thumb",
	stableKey: "thumb-key",
	sourceHash: "hash-thumb",
	localPath: "/images/thumbs/thumb-key.webp",
	contentType: "image/webp",
	width: 50,
	height: 50,
	fileSize: 10,
};
const POSTER_ENTRY: ImageManifestEntry = {
	imageType: "poster",
	stableKey: "poster-key",
	sourceHash: "hash-poster",
	localPath: "/images/posters/poster-key.webp",
	contentType: "image/webp",
	width: 320,
	height: 480,
	fileSize: 333,
};
const BACKDROP_ENTRY: ImageManifestEntry = {
	imageType: "backdrop",
	stableKey: "backdrop-key",
	sourceHash: "hash-backdrop",
	localPath: "/images/backdrops/backdrop-key.webp",
	contentType: "image/webp",
	width: 1280,
	height: 720,
	fileSize: 222,
};
const LOGO_ENTRY: ImageManifestEntry = {
	imageType: "logo",
	stableKey: "logo-key",
	sourceHash: "hash-logo",
	localPath: "/images/logos/logo-key.webp",
	contentType: "image/webp",
	width: 200,
	height: 100,
	fileSize: 44,
};
const POSTER_V2_ENTRY: ImageManifestEntry = {
	imageType: "poster",
	stableKey: "poster-v2",
	sourceHash: "hash-poster-v2",
	localPath: "/images/posters/poster-v2.webp",
	contentType: "image/webp",
	width: 321,
	height: 481,
	fileSize: 302,
};
// Golden bytes for poster, backdrop then logo on one owner, captured from the per-image records.
const GOLDEN_MANIFEST = `{
  "version": 1,
  "ownerStableKey": "owner-golden",
  "entries": [
    {
      "imageType": "poster",
      "stableKey": "poster-key",
      "sourceHash": "hash-poster",
      "localPath": "/images/posters/poster-key.webp",
      "contentType": "image/webp",
      "width": 320,
      "height": 480,
      "fileSize": 333
    },
    {
      "imageType": "backdrop",
      "stableKey": "backdrop-key",
      "sourceHash": "hash-backdrop",
      "localPath": "/images/backdrops/backdrop-key.webp",
      "contentType": "image/webp",
      "width": 1280,
      "height": 720,
      "fileSize": 222
    },
    {
      "imageType": "logo",
      "stableKey": "logo-key",
      "sourceHash": "hash-logo",
      "localPath": "/images/logos/logo-key.webp",
      "contentType": "image/webp",
      "width": 200,
      "height": 100,
      "fileSize": 44
    }
  ]
}
`;

const persistedFor = (input: { type: string; key: string; hash: string; size: number; width: number; height: number }) => ({
	localPath: `/images/${input.type}/${input.key}.webp`,
	contentType: "image/webp",
	width: input.width,
	height: input.height,
	fileSize: input.size,
	sourceHash: input.hash,
	stableKey: input.key,
});

const realGetFileStats = getFileStats;

describe("image manifest", () => {
	let root: string;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "reelvault-image-manifest-"));
	});

	afterEach(async () => {
		await removeTree(root);
	});

	test("parses a manifest into the fields adoption needs", () => {
		expect(parseImageManifest(JSON.stringify(MANIFEST))).toEqual(MANIFEST);
	});

	test("writes and reads back the same manifest", async () => {
		await writeImageManifest(root, MANIFEST);

		expect(await readImageManifest(root, OWNER)).toEqual(MANIFEST);
	});

	test("merges a changed manifest with one stat of the existing bytes", async () => {
		await writeImageManifest(root, MANIFEST);
		let stats = 0;
		mockModuleWithRealExports("@/utils/filesystem/file.utils", {
			getFileStats: async (manifestPath: string) => {
				stats++;

				return await realGetFileStats(manifestPath);
			},
		});
		try {
			await writeImageManifest(root, { ...MANIFEST, entries: [{ ...ENTRY, stableKey: "v1:local:next" }] });
		} finally {
			restoreModuleMocks();
		}

		expect(stats).toBe(1);
		expect((await readImageManifest(root, OWNER))?.entries.map((entry) => entry.stableKey)).toEqual(["v1:local:next"]);
	});

	test("replacing an image type keeps one entry for that slot", async () => {
		const replacement: ImageManifestEntry = { ...ENTRY, stableKey: "v1:local:replacement", sourceHash: "replacement-hash" };

		await writeImageManifest(root, MANIFEST);
		await writeImageManifest(root, { ...MANIFEST, entries: [replacement] });

		expect((await readImageManifest(root, OWNER))?.entries).toEqual([replacement]);
	});

	test("caps an owner at 200 entries, keeping the newest ones", async () => {
		const entries = Array.from({ length: MAX_IMAGE_MANIFEST_ENTRIES + 1 }, (_, index) => ({
			...ENTRY,
			imageType: `type-${index + 1}`,
		}));

		await writeImageManifest(root, { ...MANIFEST, entries });

		const stored = (await readImageManifest(root, OWNER))?.entries ?? [];
		expect(stored).toHaveLength(200);
		expect(stored[0]?.imageType).toBe("type-2");
		expect(stored.at(-1)?.imageType).toBe("type-201");
	});

	test("keeps every entry when one owner's poster, backdrop and logo are recorded together", async () => {
		const persisted = {
			localPath: "/images/posters/blob.webp",
			contentType: "image/webp",
			width: 320,
			height: 240,
			fileSize: 4,
			sourceHash: "9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a",
			stableKey: "v1:local:literal-stable",
		};

		await Promise.all([
			recordImageManifest(OWNER, "poster", { ...persisted, stableKey: "poster-key" }, root),
			recordImageManifest(OWNER, "backdrop", { ...persisted, stableKey: "backdrop-key" }, root),
			recordImageManifest(OWNER, "logo", { ...persisted, stableKey: "logo-key" }, root),
		]);

		const stored = (await readImageManifest(root, OWNER))?.entries ?? [];
		expect(
			stored.map((entry) => [entry.imageType, entry.stableKey]).toSorted((a, b) => `${a[0]}:${a[1]}`.localeCompare(`${b[0]}:${b[1]}`)),
		).toEqual([
			["backdrop", "backdrop-key"],
			["logo", "logo-key"],
			["poster", "poster-key"],
		]);
	});

	test("treats corrupt and wrong-version manifests as absent", () => {
		expect(parseImageManifest("{")).toBeUndefined();
		expect(parseImageManifest(JSON.stringify({ ...MANIFEST, version: 2 }))).toBeUndefined();
		expect(parseImageManifest(JSON.stringify({ ...MANIFEST, entries: [{ ...ENTRY, fileSize: -1 }] }))).toBeUndefined();
	});
});

describe("image manifest batch", () => {
	const THUMB = persistedFor({ type: "thumbs", key: "thumb-key", hash: "hash-thumb", size: 10, width: 50, height: 50 });
	const POSTER = persistedFor({ type: "posters", key: "poster-key", hash: "hash-poster", size: 333, width: 320, height: 480 });
	const BACKDROP = persistedFor({ type: "backdrops", key: "backdrop-key", hash: "hash-backdrop", size: 222, width: 1280, height: 720 });
	const LOGO = persistedFor({ type: "logos", key: "logo-key", hash: "hash-logo", size: 44, width: 200, height: 100 });

	let root: string;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "reelvault-image-manifest-batch-"));
	});

	afterEach(async () => {
		await removeTree(root);
	});

	test("batch flush writes one image exactly as recording it alone did", async () => {
		const batch = new ImageManifestBatch(root);
		batch.record(
			"owner-s1",
			"poster",
			persistedFor({ type: "posters", key: "poster-key-1", hash: "hash-poster-1", size: 111, width: 320, height: 480 }),
		);

		await batch.flush();

		expect(await readImageManifest(root, "owner-s1")).toEqual({ version: 1, ownerStableKey: "owner-s1", entries: [S1_POSTER_ENTRY] });
	});

	test("batch flush merges many images in completion order behind earlier entries", async () => {
		await recordImageManifest("owner-s2", "thumb", THUMB, root);
		const batch = new ImageManifestBatch(root);
		batch.record("owner-s2", "backdrop", BACKDROP);
		batch.record("owner-s2", "poster", POSTER);
		batch.record("owner-s2", "logo", LOGO);

		await batch.flush();

		expect(await readImageManifest(root, "owner-s2")).toEqual({
			version: 1,
			ownerStableKey: "owner-s2",
			entries: [THUMB_ENTRY, BACKDROP_ENTRY, POSTER_ENTRY, LOGO_ENTRY],
		});
	});

	test("batch flush keeps the surviving images when one image of the batch failed", async () => {
		await recordImageManifest("owner-s3", "thumb", THUMB, root);
		const batch = new ImageManifestBatch(root);
		batch.record("owner-s3", "poster", POSTER);
		// The backdrop prepare failed, so the pipeline never recorded it.
		batch.record("owner-s3", "logo", LOGO);

		await batch.flush();

		expect(await readImageManifest(root, "owner-s3")).toEqual({
			version: 1,
			ownerStableKey: "owner-s3",
			entries: [THUMB_ENTRY, POSTER_ENTRY, LOGO_ENTRY],
		});
	});

	test("batch flush keeps the last duplicate slot in its completion position", async () => {
		await recordImageManifest("owner-s4", "thumb", THUMB, root);
		const batch = new ImageManifestBatch(root);
		batch.record(
			"owner-s4",
			"poster",
			persistedFor({ type: "posters", key: "poster-v1", hash: "hash-poster-v1", size: 301, width: 320, height: 480 }),
		);
		batch.record("owner-s4", "backdrop", BACKDROP);
		batch.record(
			"owner-s4",
			"poster",
			persistedFor({ type: "posters", key: "poster-v2", hash: "hash-poster-v2", size: 302, width: 321, height: 481 }),
		);

		await batch.flush();

		expect(await readImageManifest(root, "owner-s4")).toEqual({
			version: 1,
			ownerStableKey: "owner-s4",
			entries: [THUMB_ENTRY, BACKDROP_ENTRY, POSTER_V2_ENTRY],
		});
	});

	test("batch flush writes the same golden bytes as three per-image records", async () => {
		const perImageRoot = await mkdtemp(join(tmpdir(), "reelvault-image-manifest-per-image-"));
		try {
			await recordImageManifest("owner-golden", "poster", POSTER, perImageRoot);
			await recordImageManifest("owner-golden", "backdrop", BACKDROP, perImageRoot);
			await recordImageManifest("owner-golden", "logo", LOGO, perImageRoot);

			const batch = new ImageManifestBatch(root);
			batch.record("owner-golden", "poster", POSTER);
			batch.record("owner-golden", "backdrop", BACKDROP);
			batch.record("owner-golden", "logo", LOGO);
			await batch.flush();

			expect(await Bun.file(resolveImageManifestPath(perImageRoot, "owner-golden")).text()).toBe(GOLDEN_MANIFEST);
			expect(await Bun.file(resolveImageManifestPath(root, "owner-golden")).text()).toBe(GOLDEN_MANIFEST);
		} finally {
			await removeTree(perImageRoot);
		}
	});
});

describe("image manifest batch concurrency", () => {
	let root: string;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "reelvault-image-manifest-batch-concurrent-"));
	});

	afterEach(async () => {
		await removeTree(root);
	});

	test("concurrent title batches keep separate manifests", async () => {
		const batchA = new ImageManifestBatch(root);
		batchA.record(
			"owner-a",
			"poster",
			persistedFor({ type: "posters", key: "a-poster", hash: "hash-a-poster", size: 101, width: 320, height: 480 }),
		);
		batchA.record(
			"owner-a",
			"backdrop",
			persistedFor({ type: "backdrops", key: "a-backdrop", hash: "hash-a-backdrop", size: 102, width: 1280, height: 720 }),
		);
		const batchB = new ImageManifestBatch(root);
		batchB.record(
			"owner-b",
			"poster",
			persistedFor({ type: "posters", key: "b-poster", hash: "hash-b-poster", size: 201, width: 320, height: 480 }),
		);
		batchB.record(
			"owner-b",
			"logo",
			persistedFor({ type: "logos", key: "b-logo", hash: "hash-b-logo", size: 202, width: 200, height: 100 }),
		);

		await Promise.all([batchA.flush(), batchB.flush()]);

		expect(await readImageManifest(root, "owner-a")).toEqual({
			version: 1,
			ownerStableKey: "owner-a",
			entries: [
				{
					imageType: "poster",
					stableKey: "a-poster",
					sourceHash: "hash-a-poster",
					localPath: "/images/posters/a-poster.webp",
					contentType: "image/webp",
					width: 320,
					height: 480,
					fileSize: 101,
				},
				{
					imageType: "backdrop",
					stableKey: "a-backdrop",
					sourceHash: "hash-a-backdrop",
					localPath: "/images/backdrops/a-backdrop.webp",
					contentType: "image/webp",
					width: 1280,
					height: 720,
					fileSize: 102,
				},
			],
		});
		expect(await readImageManifest(root, "owner-b")).toEqual({
			version: 1,
			ownerStableKey: "owner-b",
			entries: [
				{
					imageType: "poster",
					stableKey: "b-poster",
					sourceHash: "hash-b-poster",
					localPath: "/images/posters/b-poster.webp",
					contentType: "image/webp",
					width: 320,
					height: 480,
					fileSize: 201,
				},
				{
					imageType: "logo",
					stableKey: "b-logo",
					sourceHash: "hash-b-logo",
					localPath: "/images/logos/b-logo.webp",
					contentType: "image/webp",
					width: 200,
					height: 100,
					fileSize: 202,
				},
			],
		});
	});

	test("an empty batch flush leaves no manifest", async () => {
		await new ImageManifestBatch(root).flush();

		expect(await readImageManifest(root, "owner-empty")).toBeUndefined();
	});
});
