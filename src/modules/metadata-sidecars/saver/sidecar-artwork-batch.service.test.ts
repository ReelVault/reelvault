import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import sharp from "sharp";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { metadataSidecarsService } from "@/modules/metadata-sidecars/metadata-sidecars.service";
import { SidecarMetadataStorageService } from "@/modules/metadata-sidecars/sidecar-metadata-storage.service";
import { databaseSidecarSnapshotResolver } from "@/modules/metadata-sidecars/sidecar-snapshot.resolver";
import { writeSidecarFileIfChanged } from "@/modules/metadata-sidecars/sidecar-storage.utils";
import type { SidecarStorageLibrary, SidecarStorageMediaFile } from "@/modules/metadata-sidecars/sidecar.types";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { fileVersionSignature } from "@/utils/filesystem/file.utils";

import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { SidecarArtworkBatch } from "./sidecar-artwork-batch.service";
import { SidecarArtworkExporter } from "./sidecar-artwork.exporter";

const db = useTestDatabase();
const EPISODE_COUNT = 100;
const IMAGE_COUNT = EPISODE_COUNT + 3;

function firstRow<T>(rows: T[]): T {
	const row = rows[0];
	if (!row) throw new Error("Expected the insert to return a row");

	return row;
}

interface Fixture {
	readonly root: string;
	readonly seasonDirectory: string;
	readonly library: SidecarStorageLibrary;
	readonly files: SidecarStorageMediaFile[];
	readonly storage: SidecarMetadataStorageService;
	readonly encodes: () => number;
	readonly versionStats: () => number;
}

/** Seeds 100 episodes of one series, each with its own thumb, and a counting artwork exporter. */
async function seedFixture(root: string): Promise<Fixture> {
	const sources = join(root, "sources");
	const showDirectory = join(root, "show");
	const seasonDirectory = join(showDirectory, "Season 01");
	await mkdir(sources);
	await mkdir(seasonDirectory, { recursive: true });

	const source = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 200, g: 10, b: 10 } } })
		.webp()
		.toBuffer();
	const client = db.client();
	const insertImage = async (name: string): Promise<string> => {
		const localPath = join(sources, name);
		await Bun.write(localPath, source);

		return firstRow(
			await client
				.insert(schema.images)
				.values({ stableKey: name, localPath, contentType: "image/webp" })
				.returning({ id: schema.images.id }),
		).id;
	};

	const posterId = await insertImage("poster.webp");
	const backdropId = await insertImage("backdrop.webp");
	const seasonImageId = await insertImage("season.webp");
	await client.insert(schema.metadata).values({
		id: "series-1",
		stableKey: "series-1",
		title: "Show",
		type: "tv_show",
		releaseDate: "2019-01-01",
	});
	await client.insert(schema.metadataImages).values([
		{ metadataId: "series-1", imageId: posterId, imageType: "poster" },
		{ metadataId: "series-1", imageId: backdropId, imageType: "backdrop" },
	]);
	await client
		.insert(schema.seasons)
		.values({ id: "season-1", stableKey: "season-1", metadataId: "series-1", seasonNumber: 1, imageId: seasonImageId });

	const files: SidecarStorageMediaFile[] = [];
	for (let index = 1; index <= EPISODE_COUNT; index++) {
		const imageId = await insertImage(`episode-${index}.webp`);
		const episodeId = `episode-${index}`;
		await client.insert(schema.episodes).values({
			id: episodeId,
			stableKey: episodeId,
			seasonId: "season-1",
			episodeNumber: index,
			title: `Episode ${index}`,
			imageId,
		});
		files.push({
			filePath: join(seasonDirectory, `s01e${String(index).padStart(3, "0")}.mkv`),
			metadataId: "series-1",
			movieId: null,
			episodeId,
		});
	}

	let encodes = 0;
	let versionStats = 0;
	const exporter = new SidecarArtworkExporter({
		reencodeImage: () => {
			encodes++;

			return Promise.resolve(Buffer.from(`jpeg-${encodes}`));
		},
		versionSignature: async (path) => {
			versionStats++;

			return await fileVersionSignature(path);
		},
	});
	const storage = new SidecarMetadataStorageService(metadataSidecarsService.createSidecarWriter(databaseSidecarSnapshotResolver), exporter);

	return {
		root,
		seasonDirectory,
		library: { metadataStorageMode: "sidecar", paths: [{ path: root, metadataStorageMode: null }] },
		files,
		storage,
		encodes: () => encodes,
		versionStats: () => versionStats,
	};
}

function batchFor(fixture: Fixture): SidecarArtworkBatch {
	return new SidecarArtworkBatch({
		save: (library, files) => fixture.storage.saveLibraryMedia(library, files),
		flushWindowMs: 60_000,
	});
}

async function jpegFiles(fixture: Fixture): Promise<Map<string, string>> {
	const contents = new Map<string, string>();
	for (const directory of [join(fixture.root, "show"), fixture.seasonDirectory]) {
		for (const name of await readdir(directory)) {
			if (!name.endsWith(".jpg")) continue;

			contents.set(name, await readFile(join(directory, name), "utf8"));
		}
	}

	return contents;
}

describe("SidecarArtworkBatch", () => {
	test("writes one series poster/backdrop and one season poster for 100 episodes while keeping every thumb", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-artwork-batch-"));
		try {
			const fixture = await seedFixture(root);
			const batch = batchFor(fixture);
			const waits: Array<Promise<void>> = [];
			for (const file of fixture.files) waits.push(batch.enqueue(fixture.library, [file]));

			expect(batch.size).toBe(EPISODE_COUNT);
			await batch.flush();
			await Promise.all(waits);

			const seriesDirectory = join(root, "show");
			expect((await readdir(seriesDirectory)).toSorted()).toEqual(["Season 01", "fanart.jpg", "poster.jpg", "tvshow.reelvault.nfo"]);
			const seasonFiles = await readdir(fixture.seasonDirectory);
			expect(seasonFiles.filter((name) => name.endsWith("-thumb.jpg"))).toHaveLength(EPISODE_COUNT);
			expect(seasonFiles.filter((name) => name.endsWith(".jpg") && !name.endsWith("-thumb.jpg"))).toEqual(["season01-poster.jpg"]);
			expect(fixture.encodes()).toBe(IMAGE_COUNT);
			// Every artwork attempt stats source and target: 103 batched writes
			// instead of the 400 attempts a per-file save would issue.
			expect(fixture.versionStats()).toBe(IMAGE_COUNT * 2);
		} finally {
			await removeTree(root);
		}
	});

	test("writes no images when an unchanged 100-episode batch is flushed again", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-artwork-batch-"));
		try {
			const fixture = await seedFixture(root);
			const firstBatch = batchFor(fixture);
			const firstWaits = fixture.files.map((file) => firstBatch.enqueue(fixture.library, [file]));
			await firstBatch.flush();
			await Promise.all(firstWaits);
			const before = await jpegFiles(fixture);

			const secondBatch = batchFor(fixture);
			const secondWaits = fixture.files.map((file) => secondBatch.enqueue(fixture.library, [file]));
			await secondBatch.flush();
			await Promise.all(secondWaits);

			expect(await jpegFiles(fixture)).toEqual(before);
			expect(fixture.encodes()).toBe(IMAGE_COUNT);
			expect(fixture.versionStats()).toBe(IMAGE_COUNT * 4);
		} finally {
			await removeTree(root);
		}
	});

	test("keeps written targets and leaves no partial image when one group fails mid-flush", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-artifact-batch-"));
		try {
			const first = join(root, "first.jpg");
			const failed = join(root, "failed.jpg");
			const last = join(root, "last.jpg");
			const batch = new SidecarArtworkBatch({
				save: async (_library, files) => {
					const target = files[0]?.filePath;
					if (target === failed) throw new Error("disk full");
					if (target) await writeSidecarFileIfChanged(target, `jpeg-${target}`);
				},
				flushWindowMs: 60_000,
			});
			const library = { metadataStorageMode: "sidecar" as const, paths: [] };
			const file = (filePath: string): SidecarStorageMediaFile => ({
				filePath,
				metadataId: "series-1",
				movieId: null,
				episodeId: null,
			});
			const waits = [
				batch.enqueue({ ...library, paths: [{ path: root, metadataStorageMode: null }] }, [file(first)]),
				// The failed group rejects its own waiter; the others must still settle.
				batch
					.enqueue({ ...library, paths: [{ path: join(root, "other"), metadataStorageMode: null }] }, [file(failed)])
					.catch(() => undefined),
				batch.enqueue({ ...library, paths: [{ path: join(root, "next"), metadataStorageMode: null }] }, [file(last)]),
			];

			await batch.flush();
			await Promise.all(waits);

			expect(await readFile(first, "utf8")).toBe(`jpeg-${first}`);
			expect(await readFile(last, "utf8")).toBe(`jpeg-${last}`);
			expect((await readdir(root)).toSorted()).toEqual(["first.jpg", "last.jpg"]);
		} finally {
			await removeTree(root);
		}
	});
});

test("resolves the enqueue promise only after the batch has written the file", async () => {
	let written = false;
	const batch = new SidecarArtworkBatch({
		save: () => {
			written = true;

			return Promise.resolve();
		},
		flushWindowMs: 60_000,
	});
	let settled = false;
	const wait = batch.enqueue({ metadataStorageMode: "sidecar" as const, paths: [] }, [
		{ filePath: "/tmp/never-written.mkv", metadataId: "series-1", movieId: null, episodeId: "episode-1" },
	]);

	const settledPromise = wait.then(() => {
		settled = true;
	});
	expect(settled).toBe(false);
	expect(written).toBe(false);

	await batch.flush();
	await wait;
	await settledPromise;

	expect(written).toBe(true);
	expect(settled).toBe(true);
});
