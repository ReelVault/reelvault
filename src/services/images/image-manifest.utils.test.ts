import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTree } from "@/utils/filesystem/directory.utils";
import {
	type ImageManifest,
	type ImageManifestEntry,
	MAX_IMAGE_MANIFEST_ENTRIES,
	parseImageManifest,
	readImageManifest,
	recordImageManifest,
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
