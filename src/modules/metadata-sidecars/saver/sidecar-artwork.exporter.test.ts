import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import sharp from "sharp";

import { SystemResourcesService } from "@/config/system-resources.service";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { MIB } from "@/utils/bytes/bytes.utils";
import { removeTree } from "@/utils/filesystem/directory.utils";

import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { createSidecarExportStampCache, SidecarArtworkExporter, sidecarExportStampCacheMaxSize } from "./sidecar-artwork.exporter";

const db = useTestDatabase();

function firstRow<T>(rows: T[]): T {
	const row = rows[0];
	if (!row) throw new Error("Expected the insert to return a row");

	return row;
}

async function writeWebp(path: string): Promise<void> {
	await Bun.write(
		path,
		await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 200, g: 10, b: 10 } } })
			.webp()
			.toBuffer(),
	);
}

/** Writes a webp file, persists it as an image row, and returns the image id. */
async function createImage(path: string): Promise<string> {
	await writeWebp(path);
	const image = firstRow(
		await db
			.client()
			.insert(schema.images)
			.values({ stableKey: crypto.randomUUID(), localPath: path, contentType: "image/webp" })
			.returning({ id: schema.images.id }),
	);

	return image.id;
}

/** Persists a movie row and links the given poster and backdrop images to it. */
async function createMetadata(metadataId: string, links: { poster?: string; backdrop?: string }): Promise<void> {
	const client = db.client();
	const metadata = firstRow(
		await client
			.insert(schema.metadata)
			.values({ id: metadataId, stableKey: metadataId, title: metadataId, type: "movie", releaseDate: "2020-01-01" })
			.returning({ id: schema.metadata.id }),
	);
	if (links.poster)
		await client.insert(schema.metadataImages).values({ metadataId: metadata.id, imageId: links.poster, imageType: "poster" });
	if (links.backdrop) {
		await client.insert(schema.metadataImages).values({ metadataId: metadata.id, imageId: links.backdrop, imageType: "backdrop" });
	}
}

/** Persists an image row with a fixed id and source path; the file itself need not exist for a marking exporter. */
async function createImageRow(id: string, localPath: string): Promise<void> {
	await db
		.client()
		.insert(schema.images)
		.values({ id, stableKey: `stable-${id}`, localPath, contentType: "image/webp" });
}

async function linkImage(metadataId: string, imageId: string, imageType: "poster" | "backdrop" | "logo" | "thumbnail"): Promise<void> {
	await db.client().insert(schema.metadataImages).values({ metadataId, imageId, imageType });
}

/** Encoder stand-in that names the source it read, so the exported bytes show which image won. */
function sourceMarkingExporter(): SidecarArtworkExporter {
	return new SidecarArtworkExporter({
		reencodeImage: (input) => Promise.resolve(Buffer.from(`from:${basename(String(input))}`)),
	});
}

/** Encoder stand-in that writes a numbered marker per call, so the stored bytes show which export ran last. */
function markingExporter(): SidecarArtworkExporter {
	let encodes = 0;

	return new SidecarArtworkExporter({
		reencodeImage: () => {
			encodes++;

			return Promise.resolve(Buffer.from(`jpeg-${encodes}`));
		},
	});
}

describe("SidecarArtworkExporter exports artwork", () => {
	test("exports poster.jpg and fanart.jpg next to a title as jpeg", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-artwork-"));
		try {
			await mkdir(join(directory, "sources"));
			await mkdir(join(directory, "target"));
			await createMetadata("metadata-1", {
				poster: await createImage(join(directory, "sources", "poster.webp")),
				backdrop: await createImage(join(directory, "sources", "backdrop.webp")),
			});

			const written = await new SidecarArtworkExporter().saveTitleArtwork({
				metadataId: "metadata-1",
				directory: join(directory, "target"),
			});

			expect(written).toEqual([join(directory, "target", "poster.jpg"), join(directory, "target", "fanart.jpg")]);
			for (const file of written) {
				const metadata = await sharp(await readFile(file)).metadata();
				expect(metadata.format).toBe("jpeg");
			}
		} finally {
			await removeTree(directory);
		}
	});

	test("exports the season poster and episode thumbnail by their conventional names", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-artwork-"));
		try {
			await mkdir(join(directory, "target"));
			const imageId = await createImage(join(directory, "still.webp"));

			const exporter = new SidecarArtworkExporter();
			const season = await exporter.saveSeasonArtwork({ imageId, directory: join(directory, "target"), seasonNumber: 2 });
			const episode = await exporter.saveEpisodeArtwork({ imageId, directory: join(directory, "target"), videoBaseName: "S01E01" });

			expect(season).toEqual([join(directory, "target", "season02-poster.jpg")]);
			expect(episode).toEqual([join(directory, "target", "S01E01-thumb.jpg")]);
		} finally {
			await removeTree(directory);
		}
	});

	test("skips exports without a persisted image", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-artwork-"));
		try {
			await mkdir(join(directory, "target"));
			const exporter = new SidecarArtworkExporter();

			const title = await exporter.saveTitleArtwork({ metadataId: "metadata-404", directory: join(directory, "target") });
			const episode = await exporter.saveEpisodeArtwork({
				imageId: "image-404",
				directory: join(directory, "target"),
				videoBaseName: "S01E01",
			});
			const noImageId = await exporter.saveSeasonArtwork({ imageId: null, directory: join(directory, "target"), seasonNumber: 1 });

			expect(title).toEqual([]);
			expect(episode).toEqual([]);
			expect(noImageId).toEqual([]);
			expect(await readdir(join(directory, "target"))).toEqual([]);
		} finally {
			await removeTree(directory);
		}
	});
});

describe("SidecarArtworkExporter single-image titles", () => {
	test("exports only poster.jpg when a title has a poster and no backdrop", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-artwork-"));
		try {
			await mkdir(join(directory, "sources"));
			await mkdir(join(directory, "target"));
			await createMetadata("metadata-1", { poster: await createImage(join(directory, "sources", "poster.webp")) });

			const written = await new SidecarArtworkExporter().saveTitleArtwork({
				metadataId: "metadata-1",
				directory: join(directory, "target"),
			});

			expect(written).toEqual([join(directory, "target", "poster.jpg")]);
			expect(await readdir(join(directory, "target"))).toEqual(["poster.jpg"]);
		} finally {
			await removeTree(directory);
		}
	});

	test("exports only fanart.jpg when a title has a backdrop and no poster", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-artwork-"));
		try {
			await mkdir(join(directory, "sources"));
			await mkdir(join(directory, "target"));
			await createMetadata("metadata-1", { backdrop: await createImage(join(directory, "sources", "backdrop.webp")) });

			const written = await new SidecarArtworkExporter().saveTitleArtwork({
				metadataId: "metadata-1",
				directory: join(directory, "target"),
			});

			expect(written).toEqual([join(directory, "target", "fanart.jpg")]);
			expect(await readdir(join(directory, "target"))).toEqual(["fanart.jpg"]);
		} finally {
			await removeTree(directory);
		}
	});

	test("exports nothing when a title holds neither a poster nor a backdrop", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-artwork-"));
		try {
			await mkdir(join(directory, "target"));
			await createMetadata("metadata-1", {});

			const written = await new SidecarArtworkExporter().saveTitleArtwork({
				metadataId: "metadata-1",
				directory: join(directory, "target"),
			});

			expect(written).toEqual([]);
			expect(await readdir(join(directory, "target"))).toEqual([]);
		} finally {
			await removeTree(directory);
		}
	});
});

describe("SidecarArtworkExporter title artwork selection", () => {
	test("exports the smallest-id poster and backdrop when a title holds several of each type", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-artwork-"));
		try {
			await mkdir(join(directory, "sources"));
			await mkdir(join(directory, "target"));
			await createMetadata("metadata-1", {});
			await createImageRow("img-zzz-poster", join(directory, "sources", "poster-zzz.webp"));
			await createImageRow("img-aaa-poster", join(directory, "sources", "poster-aaa.webp"));
			await createImageRow("img-zzz-backdrop", join(directory, "sources", "backdrop-zzz.webp"));
			await createImageRow("img-aaa-backdrop", join(directory, "sources", "backdrop-aaa.webp"));
			// Linked in reverse id order: the winner is the smallest image id, not the first link.
			await linkImage("metadata-1", "img-zzz-poster", "poster");
			await linkImage("metadata-1", "img-aaa-poster", "poster");
			await linkImage("metadata-1", "img-zzz-backdrop", "backdrop");
			await linkImage("metadata-1", "img-aaa-backdrop", "backdrop");

			const written = await sourceMarkingExporter().saveTitleArtwork({
				metadataId: "metadata-1",
				directory: join(directory, "target"),
			});

			expect(written).toEqual([join(directory, "target", "poster.jpg"), join(directory, "target", "fanart.jpg")]);
			expect(await readFile(join(directory, "target", "poster.jpg"), "utf8")).toBe("from:poster-aaa.webp");
			expect(await readFile(join(directory, "target", "fanart.jpg"), "utf8")).toBe("from:backdrop-aaa.webp");
		} finally {
			await removeTree(directory);
		}
	});

	test("exports only the title's own poster when logo, thumbnail and another title's poster exist", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-artwork-"));
		try {
			await mkdir(join(directory, "sources"));
			await mkdir(join(directory, "target"));
			await createMetadata("metadata-1", {});
			await createMetadata("metadata-2", {});
			await createImageRow("img-logo", join(directory, "sources", "logo-source.webp"));
			await createImageRow("img-thumb", join(directory, "sources", "thumb-source.webp"));
			await createImageRow("img-other-poster", join(directory, "sources", "other-poster.webp"));
			await createImageRow("img-poster", join(directory, "sources", "poster-source.webp"));
			await linkImage("metadata-1", "img-logo", "logo");
			await linkImage("metadata-1", "img-thumb", "thumbnail");
			await linkImage("metadata-2", "img-other-poster", "poster");
			await linkImage("metadata-1", "img-poster", "poster");

			const written = await sourceMarkingExporter().saveTitleArtwork({
				metadataId: "metadata-1",
				directory: join(directory, "target"),
			});

			expect(written).toEqual([join(directory, "target", "poster.jpg")]);
			expect(await readFile(join(directory, "target", "poster.jpg"), "utf8")).toBe("from:poster-source.webp");
			expect(await readdir(join(directory, "target"))).toEqual(["poster.jpg"]);
		} finally {
			await removeTree(directory);
		}
	});

	test("exports the backdrop and no poster when the poster file is missing on disk", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-artwork-"));
		try {
			await mkdir(join(directory, "sources"));
			await mkdir(join(directory, "target"));
			await createMetadata("metadata-1", { backdrop: await createImage(join(directory, "sources", "backdrop.webp")) });
			await createImageRow("img-missing-poster", join(directory, "sources", "missing.webp"));
			await linkImage("metadata-1", "img-missing-poster", "poster");

			const written = await new SidecarArtworkExporter().saveTitleArtwork({
				metadataId: "metadata-1",
				directory: join(directory, "target"),
			});

			expect(written).toEqual([join(directory, "target", "fanart.jpg")]);
			expect(await readdir(join(directory, "target"))).toEqual(["fanart.jpg"]);
		} finally {
			await removeTree(directory);
		}
	});
});

describe("SidecarArtworkExporter skips unchanged exports", () => {
	test("keeps the file when a re-encode yields the bytes already on disk", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-artwork-"));
		try {
			await mkdir(join(directory, "sources"));
			await mkdir(join(directory, "target"));
			await createMetadata("metadata-1", {
				poster: await createImage(join(directory, "sources", "poster.webp")),
				backdrop: await createImage(join(directory, "sources", "backdrop.webp")),
			});
			const target = join(directory, "target");
			const exporter = new SidecarArtworkExporter();
			await exporter.saveTitleArtwork({ metadataId: "metadata-1", directory: target });
			const exported = await readFile(join(target, "poster.jpg"));

			// Touching the file changes its signature, so the stamp misses; the
			// re-encode produces identical bytes and nothing is rewritten.
			const later = new Date(Date.now() + 60_000);
			await utimes(join(target, "poster.jpg"), later, later);
			const second = await exporter.saveTitleArtwork({ metadataId: "metadata-1", directory: target });

			expect(second).toEqual([]);
			expect(await readFile(join(target, "poster.jpg"))).toEqual(exported);
		} finally {
			await removeTree(directory);
		}
	});

	test("skips the re-encode when neither the source nor the target changed", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-artwork-"));
		try {
			await mkdir(join(directory, "sources"));
			await mkdir(join(directory, "target"));
			await createMetadata("metadata-1", {
				poster: await createImage(join(directory, "sources", "poster.webp")),
				backdrop: await createImage(join(directory, "sources", "backdrop.webp")),
			});
			const exporter = markingExporter();
			const target = join(directory, "target");

			expect(await exporter.saveTitleArtwork({ metadataId: "metadata-1", directory: target })).toHaveLength(2);
			const exported = [await readFile(join(target, "poster.jpg"), "utf8"), await readFile(join(target, "fanart.jpg"), "utf8")];
			expect(exported.toSorted()).toEqual(["jpeg-1", "jpeg-2"]);

			expect(await exporter.saveTitleArtwork({ metadataId: "metadata-1", directory: target })).toEqual([]);
			expect([await readFile(join(target, "poster.jpg"), "utf8"), await readFile(join(target, "fanart.jpg"), "utf8")]).toEqual(exported);
		} finally {
			await removeTree(directory);
		}
	});
});

describe("SidecarArtworkExporter re-exports changed files", () => {
	test("re-exports the poster after its source changes and leaves the backdrop alone", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-artwork-"));
		try {
			await mkdir(join(directory, "sources"));
			await mkdir(join(directory, "target"));
			const posterSource = join(directory, "sources", "poster.webp");
			await createMetadata("metadata-1", {
				poster: await createImage(posterSource),
				backdrop: await createImage(join(directory, "sources", "backdrop.webp")),
			});
			const target = join(directory, "target");
			const exporter = markingExporter();
			await exporter.saveTitleArtwork({ metadataId: "metadata-1", directory: target });
			const fanartBefore = await readFile(join(target, "fanart.jpg"), "utf8");

			await Bun.write(posterSource, "a different, longer source payload");
			const second = await exporter.saveTitleArtwork({ metadataId: "metadata-1", directory: target });

			expect(second).toEqual([join(target, "poster.jpg")]);
			expect(await readFile(join(target, "poster.jpg"), "utf8")).toBe("jpeg-3");
			expect(await readFile(join(target, "fanart.jpg"), "utf8")).toBe(fanartBefore);
		} finally {
			await removeTree(directory);
		}
	});

	test("re-exports a target replaced outside the exporter", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-artwork-"));
		try {
			await mkdir(join(directory, "sources"));
			await mkdir(join(directory, "target"));
			await createMetadata("metadata-1", {
				poster: await createImage(join(directory, "sources", "poster.webp")),
				backdrop: await createImage(join(directory, "sources", "backdrop.webp")),
			});
			const target = join(directory, "target");
			const exporter = markingExporter();
			await exporter.saveTitleArtwork({ metadataId: "metadata-1", directory: target });

			await Bun.write(join(target, "poster.jpg"), "externally edited poster");
			const second = await exporter.saveTitleArtwork({ metadataId: "metadata-1", directory: target });

			expect(second).toEqual([join(target, "poster.jpg")]);
			expect(await readFile(join(target, "poster.jpg"), "utf8")).toBe("jpeg-3");
		} finally {
			await removeTree(directory);
		}
	});
});

describe("SidecarArtworkExporter stamp cache", () => {
	test("sizes the stamp cache to a 10,000-title library from installed memory", () => {
		const atGiB = (gib: number): SystemResourcesService => new SystemResourcesService({ totalMemoryKiB: () => gib * MIB });

		// Two stamps per title (poster + backdrop): 20,000 entries hold 10,000 titles.
		expect(sidecarExportStampCacheMaxSize(new SystemResourcesService({ totalMemoryKiB: () => undefined }))).toBe(2048);
		expect(sidecarExportStampCacheMaxSize(atGiB(1))).toBe(10_000);
		expect(sidecarExportStampCacheMaxSize(atGiB(2))).toBe(20_000);
		expect(sidecarExportStampCacheMaxSize(atGiB(8))).toBe(20_000);
		expect(createSidecarExportStampCache({ resources: atGiB(8) }).stats().maxSize).toBe(20_000);
	});

	test("re-encodes the oldest season poster after the stamp cache evicts it and skips a retained one", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-artwork-"));
		try {
			await mkdir(join(directory, "sources"));
			await mkdir(join(directory, "target"));
			const first = await createImage(join(directory, "sources", "first.webp"));
			const second = await createImage(join(directory, "sources", "second.webp"));
			const third = await createImage(join(directory, "sources", "third.webp"));
			const target = join(directory, "target");
			let encodes = 0;
			const exporter = new SidecarArtworkExporter({
				reencodeImage: () => {
					encodes++;

					return Promise.resolve(Buffer.from(`jpeg-${encodes}`));
				},
				stampCache: createSidecarExportStampCache({ maxSize: 2 }),
			});

			expect(await exporter.saveSeasonArtwork({ imageId: first, directory: target, seasonNumber: 1 })).toEqual([
				join(target, "season01-poster.jpg"),
			]);
			expect(await exporter.saveSeasonArtwork({ imageId: second, directory: target, seasonNumber: 2 })).toEqual([
				join(target, "season02-poster.jpg"),
			]);
			expect(await exporter.saveSeasonArtwork({ imageId: third, directory: target, seasonNumber: 3 })).toEqual([
				join(target, "season03-poster.jpg"),
			]);
			expect(encodes).toBe(3);

			expect(await exporter.saveSeasonArtwork({ imageId: first, directory: target, seasonNumber: 1 })).toEqual([
				join(target, "season01-poster.jpg"),
			]);
			expect(await readFile(join(target, "season01-poster.jpg"), "utf8")).toBe("jpeg-4");
			expect(await exporter.saveSeasonArtwork({ imageId: third, directory: target, seasonNumber: 3 })).toEqual([]);
			expect(await readFile(join(target, "season03-poster.jpg"), "utf8")).toBe("jpeg-3");
			expect(encodes).toBe(4);
		} finally {
			await removeTree(directory);
		}
	});
});
