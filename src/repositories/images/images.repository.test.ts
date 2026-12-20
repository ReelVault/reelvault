import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { imageRepository, type PersistedImageInput } from "./images.repository";

/** Same isolation as the shared helper, with per-statement counting enabled. */
function useCountingTestDatabase() {
	let factory: DatabaseFactory | undefined;
	let tempDir = "";
	let spies: Array<{ mockRestore(): void }> = [];

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-images-db-"));
		factory = new DatabaseFactory(join(tempDir, "test.sqlite"), { queryStats: true });
		factory.migrate();
		const current = () => factory as DatabaseFactory;
		spies = [
			spyOn(databaseFactory, "getClient").mockImplementation((options) => current().getClient(options)),
			spyOn(databaseFactory, "transaction").mockImplementation((callback, options) => current().transaction(callback, options)),
		];
	});

	afterEach(() => {
		for (const spy of spies.splice(0)) spy.mockRestore();
		factory?.shutdown();
		factory = undefined;
		removeTreeSync(tempDir);
	});

	return {
		client: () => (factory as DatabaseFactory).getClient(),
		sqlite: () => (factory as DatabaseFactory).sqlite,
		statementCount: () => (factory as DatabaseFactory).getQueryStats().queryCount,
		resetStatementCount: () => (factory as DatabaseFactory).resetQueryStats(),
	};
}

const db = useCountingTestDatabase();

const POSTER: PersistedImageInput = {
	localPath: "/images/poster-1.jpg",
	contentType: "image/jpeg",
	width: 600,
	height: 900,
	fileSize: 10_000,
	sourceHash: "poster-hash-1",
	stableKey: "poster-stable-1",
};

const BACKDROP: PersistedImageInput = {
	...POSTER,
	localPath: "/images/backdrop-1.jpg",
	sourceHash: "backdrop-hash-1",
	stableKey: "backdrop-stable-1",
};

const LOGO: PersistedImageInput = {
	...POSTER,
	localPath: "/images/logo-1.png",
	sourceHash: "logo-hash-1",
	stableKey: "logo-stable-1",
};

const REPLACEMENT_POSTER: PersistedImageInput = {
	...POSTER,
	localPath: "/images/poster-2.jpg",
	sourceHash: "poster-hash-2",
	stableKey: "poster-stable-2",
};

const LIBRARY_IMAGE: PersistedImageInput = {
	localPath: "/images/libraries/lib-1.webp",
	contentType: "image/webp",
	width: 1024,
	height: 576,
	fileSize: 20_000,
	sourceHash: "library-hash-1",
	stableKey: "library-stable-1",
};

const REPLACEMENT_LIBRARY_IMAGE: PersistedImageInput = {
	...LIBRARY_IMAGE,
	localPath: "/images/libraries/lib-1-replacement.webp",
	sourceHash: "library-hash-2",
	stableKey: "library-stable-2",
};

async function insertTitle(id: string): Promise<void> {
	await db.client().insert(schema.metadata).values({ id, stableKey: id, title: id, type: "movie", releaseDate: "2020-01-01" });
}

async function insertLibrary(id: string): Promise<void> {
	await db
		.client()
		.insert(schema.libraries)
		.values({ id, name: `Library ${id}`, type: "movies" });
}

function storedLibraryImageId(libraryId: string): string | null {
	const row = db.sqlite().query("SELECT image_id AS imageId FROM libraries WHERE id = ?").get(libraryId) as
		| { imageId: string | null }
		| undefined;

	return row?.imageId ?? null;
}

function storedImageCount(): number {
	return (db.sqlite().query("SELECT count(*) AS n FROM images").get() as { n: number }).n;
}

interface StoredImage {
	id: string;
	stableKey: string;
	localPath: string;
	contentType: string;
	width: number | null;
	height: number | null;
	fileSize: number | null;
	optimizationVersion: number | null;
}

function imageByPath(localPath: string): StoredImage | null {
	return db
		.sqlite()
		.query(
			"SELECT id, stable_key AS stableKey, local_path AS localPath, content_type AS contentType, width, height, file_size AS fileSize, optimization_version AS optimizationVersion FROM images WHERE local_path = ?",
		)
		.get(localPath) as StoredImage | null;
}

function storedHasPoster(metadataId: string): number | null {
	const row = db.sqlite().query("SELECT has_poster AS value FROM metadata WHERE id = ?").get(metadataId) as
		| { value: number | null }
		| undefined;

	return row?.value ?? null;
}

function storedSlots(metadataId: string): Array<{ imageType: string; imageId: string }> {
	return db
		.sqlite()
		.query("SELECT image_type AS imageType, image_id AS imageId FROM metadata_images WHERE metadata_id = ? ORDER BY image_type")
		.all(metadataId) as Array<{ imageType: string; imageId: string }>;
}

/** Counts writes to the metadata row, so a skipped flag refresh is observable. */
function countMetadataUpdates(): void {
	const sqlite = db.sqlite();
	sqlite.run("CREATE TABLE metadata_update_count (n INTEGER NOT NULL)");
	sqlite.run("INSERT INTO metadata_update_count VALUES (0)");
	sqlite.run("CREATE TRIGGER metadata_update_counter AFTER UPDATE ON metadata BEGIN UPDATE metadata_update_count SET n = n + 1; END");
}

function metadataUpdateCount(): number {
	return (db.sqlite().query("SELECT n FROM metadata_update_count").get() as { n: number }).n;
}

describe("imageRepository poster presence", () => {
	test("a logo is stored in its own slot without changing the poster flag", async () => {
		await insertTitle("m-1");

		await imageRepository.replaceMetadataImage("m-1", "logo", LOGO);
		const slots = storedSlots("m-1");

		expect(slots.map((row) => row.imageType)).toEqual(["logo"]);
		expect(storedHasPoster("m-1")).toBe(0);

		await imageRepository.replaceMetadataImage("m-1", "poster", POSTER);
		expect(storedHasPoster("m-1")).toBe(1);
	});

	test("attaching a poster sets the flag and deleting that image clears it", async () => {
		await insertTitle("m-1");

		await imageRepository.replaceMetadataImage("m-1", "poster", POSTER);
		expect(storedHasPoster("m-1")).toBe(1);

		await imageRepository.deleteAndReturn(imageByPath(POSTER.localPath)?.id as string);

		expect(storedHasPoster("m-1")).toBe(0);
	});

	test("replacing a poster keeps the flag set and a backdrop does not clear it", async () => {
		await insertTitle("m-1");

		await imageRepository.replaceMetadataImage("m-1", "poster", POSTER);
		await imageRepository.replaceMetadataImage("m-1", "poster", REPLACEMENT_POSTER);
		await imageRepository.replaceMetadataImage("m-1", "backdrop", BACKDROP);

		expect(storedHasPoster("m-1")).toBe(1);
	});

	test("deleting an unrelated image leaves the poster flag set", async () => {
		await insertTitle("m-1");
		await imageRepository.replaceMetadataImage("m-1", "poster", POSTER);
		await imageRepository.replaceMetadataImage("m-1", "backdrop", BACKDROP);

		await imageRepository.deleteAndReturn(imageByPath(BACKDROP.localPath)?.id as string);

		expect(storedHasPoster("m-1")).toBe(1);
	});

	test("findForFileRead returns dimensions and refreshes them after optimization", async () => {
		const id = "image-dimensions";
		await db
			.client()
			.insert(schema.images)
			.values({
				id,
				stableKey: `stable-${id}`,
				localPath: "/images/dimensions.webp",
				contentType: "image/webp",
				width: 1000,
				height: 1500,
			});

		expect(await imageRepository.findForFileRead(id)).toMatchObject({
			localPath: "/images/dimensions.webp",
			contentType: "image/webp",
			width: 1000,
			height: 1500,
		});

		await imageRepository.markImageOptimizationVersion(id, 2, { width: 640, height: 960, fileSize: 12_345 });

		expect(await imageRepository.findForFileRead(id)).toMatchObject({ width: 640, height: 960 });
	});
});

describe("imageRepository library images", () => {
	test("storing a library image replaces the previous one and clearing removes it", async () => {
		await insertLibrary("lib-1");

		const first = await imageRepository.replaceLibraryImage("lib-1", LIBRARY_IMAGE);
		const stored = imageByPath(LIBRARY_IMAGE.localPath) as StoredImage;

		expect(stored.id).toBe(first.imageId);
		expect(stored).toMatchObject({ width: 1024, height: 576, stableKey: "library-stable-1" });
		expect(storedLibraryImageId("lib-1")).toBe(first.imageId);

		const replacement = await imageRepository.replaceLibraryImage("lib-1", REPLACEMENT_LIBRARY_IMAGE);

		expect(storedLibraryImageId("lib-1")).toBe(replacement.imageId);
		expect(imageByPath(LIBRARY_IMAGE.localPath)).toBeNull();
		expect(storedImageCount()).toBe(1);

		expect(await imageRepository.clearLibraryImage("lib-1")).toBe(replacement.imageId);
		expect(storedLibraryImageId("lib-1")).toBeNull();
		expect(storedImageCount()).toBe(0);
	});

	test("clearing a library without an image leaves the library untouched", async () => {
		await insertLibrary("lib-1");

		expect(await imageRepository.clearLibraryImage("lib-1")).toBeNull();
		expect(storedLibraryImageId("lib-1")).toBeNull();
	});
});

describe("imageRepository replacement write cost", () => {
	test("a stored poster replacement preserves the rows and skips the metadata UPDATE", async () => {
		await insertTitle("m-1");
		await imageRepository.replaceMetadataImage("m-1", "poster", POSTER);
		const seeded = imageByPath(POSTER.localPath) as StoredImage;
		countMetadataUpdates();

		db.resetStatementCount();
		await imageRepository.replaceMetadataImage("m-1", "poster", REPLACEMENT_POSTER);
		const statements = db.statementCount();
		const replaced = imageByPath(REPLACEMENT_POSTER.localPath) as StoredImage;

		expect(replaced).toMatchObject({
			stableKey: "poster-stable-2",
			localPath: "/images/poster-2.jpg",
			contentType: "image/jpeg",
			width: 600,
			height: 900,
			fileSize: 10_000,
			optimizationVersion: seeded.optimizationVersion,
		});
		expect(replaced.id).not.toBe(seeded.id);
		expect(imageByPath(POSTER.localPath)).toBeNull();
		expect(storedSlots("m-1")).toEqual([{ imageType: "poster", imageId: replaced.id }]);
		expect(storedHasPoster("m-1")).toBe(1);
		expect(metadataUpdateCount()).toBe(0);
		expect(statements).toBe(5);
	});

	test("a backdrop replacement also leaves the metadata row untouched", async () => {
		await insertTitle("m-1");
		await imageRepository.replaceMetadataImage("m-1", "poster", POSTER);
		await imageRepository.replaceMetadataImage("m-1", "backdrop", BACKDROP);
		const seeded = imageByPath(BACKDROP.localPath) as StoredImage;
		countMetadataUpdates();

		await imageRepository.replaceMetadataImage("m-1", "backdrop", REPLACEMENT_POSTER);
		const replaced = imageByPath(REPLACEMENT_POSTER.localPath) as StoredImage;

		expect(storedSlots("m-1")).toEqual([
			{ imageType: "backdrop", imageId: replaced.id },
			{ imageType: "poster", imageId: (imageByPath(POSTER.localPath) as StoredImage).id },
		]);
		expect(replaced.stableKey).toBe("poster-stable-2");
		expect(replaced.id).not.toBe(seeded.id);
		expect(storedHasPoster("m-1")).toBe(1);
		expect(metadataUpdateCount()).toBe(0);
	});

	test("attaching and removing a poster each write the metadata row once", async () => {
		await insertTitle("m-1");
		countMetadataUpdates();

		await imageRepository.replaceMetadataImage("m-1", "poster", POSTER);
		expect(metadataUpdateCount()).toBe(1);
		expect(storedHasPoster("m-1")).toBe(1);

		await imageRepository.replaceMetadataImage("m-1", "backdrop", BACKDROP);
		expect(metadataUpdateCount()).toBe(1);

		await imageRepository.deleteAndReturn(imageByPath(POSTER.localPath)?.id as string);
		expect(metadataUpdateCount()).toBe(2);
		expect(storedHasPoster("m-1")).toBe(0);
	});

	test("a local_path conflict for another stable key updates that row in place", async () => {
		await insertTitle("m-1");
		await imageRepository.replaceMetadataImage("m-1", "poster", POSTER);
		const seeded = imageByPath(POSTER.localPath) as StoredImage;
		countMetadataUpdates();

		await imageRepository.replaceMetadataImage("m-1", "poster", { ...REPLACEMENT_POSTER, localPath: POSTER.localPath });
		const updated = imageByPath(POSTER.localPath) as StoredImage;

		expect(updated.id).toBe(seeded.id);
		expect(updated.stableKey).toBe("poster-stable-2");
		expect(updated.width).toBe(600);
		expect(updated.height).toBe(900);
		expect(updated.fileSize).toBe(10_000);
		expect(updated.optimizationVersion).toBe(seeded.optimizationVersion);
		expect(db.sqlite().query("SELECT count(*) AS n FROM images").get()).toEqual({ n: 1 });
		expect(storedSlots("m-1")).toEqual([{ imageType: "poster", imageId: seeded.id }]);
		expect(storedHasPoster("m-1")).toBe(1);
		expect(metadataUpdateCount()).toBe(0);
	});

	test("an image still linked to another owner survives the slot replacement", async () => {
		await insertTitle("m-1");
		await insertTitle("m-2");
		await imageRepository.replaceMetadataImage("m-1", "poster", POSTER);
		const shared = imageByPath(POSTER.localPath) as StoredImage;
		await db.client().insert(schema.metadataImages).values({ metadataId: "m-2", imageId: shared.id, imageType: "poster" });

		await imageRepository.replaceMetadataImage("m-1", "poster", REPLACEMENT_POSTER);

		expect(imageByPath(POSTER.localPath)?.id).toBe(shared.id);
		expect(storedSlots("m-1")).toEqual([{ imageType: "poster", imageId: (imageByPath(REPLACEMENT_POSTER.localPath) as StoredImage).id }]);
		expect(storedSlots("m-2")).toEqual([{ imageType: "poster", imageId: shared.id }]);
	});
});

describe("imageRepository owner targets", () => {
	test("a season target with the owner row in hand skips the season re-read", async () => {
		await insertTitle("m-owner");
		await db
			.client()
			.insert(schema.images)
			.values({ id: "img-season-owner", stableKey: "img-season-owner", localPath: "/images/season-owner.webp", contentType: "image/webp" });
		await db.client().insert(schema.seasons).values({
			id: "season-owner",
			stableKey: "season-owner-stable",
			metadataId: "m-owner",
			seasonNumber: 1,
			name: "Season 1",
			overview: "",
			imageId: "img-season-owner",
		});
		const owner = { stableKey: "season-owner-stable", imageId: "img-season-owner" };

		db.resetStatementCount();
		const threaded = await imageRepository.getSeasonTarget("m-owner", "season-owner", owner);
		expect(db.statementCount()).toBe(1);

		db.resetStatementCount();
		const reread = await imageRepository.getSeasonTarget("m-owner", "season-owner");
		expect(db.statementCount()).toBe(2);

		expect(threaded).toEqual(reread);
	});

	test("an episode target with the owner row in hand skips the episode join", async () => {
		await insertTitle("m-owner");
		await db.client().insert(schema.images).values({
			id: "img-episode-owner",
			stableKey: "img-episode-owner",
			localPath: "/images/episode-owner.webp",
			contentType: "image/webp",
		});
		await db.client().insert(schema.seasons).values({
			id: "season-owner",
			stableKey: "season-owner-stable",
			metadataId: "m-owner",
			seasonNumber: 1,
			name: "Season 1",
			overview: "",
		});
		await db.client().insert(schema.episodes).values({
			id: "episode-owner",
			stableKey: "episode-owner-stable",
			seasonId: "season-owner",
			episodeNumber: 1,
			title: "Episode 1",
			imageId: "img-episode-owner",
		});
		const owner = { stableKey: "episode-owner-stable", imageId: "img-episode-owner" };

		db.resetStatementCount();
		const threaded = await imageRepository.getEpisodeTarget("m-owner", "episode-owner", owner);
		expect(db.statementCount()).toBe(1);

		db.resetStatementCount();
		const reread = await imageRepository.getEpisodeTarget("m-owner", "episode-owner");
		expect(db.statementCount()).toBe(2);

		expect(threaded).toEqual(reread);
	});
});

describe("imageRepository outdated sweep", () => {
	async function insertImage(id: string, optimizationVersion: number | null): Promise<void> {
		await db
			.client()
			.insert(schema.images)
			.values({
				id,
				stableKey: `stable-${id}`,
				localPath: `/images/${id}.webp`,
				contentType: "image/webp",
				optimizationVersion,
			});
	}

	test("returns only unversioned and below-current images", async () => {
		await insertImage("a-outdated-null", null);
		await insertImage("b-outdated-old", 1);
		await insertImage("c-current", 2);

		expect(await imageRepository.findOutdatedImageIds(2)).toEqual(["a-outdated-null", "b-outdated-old"]);
	});

	test("returns no ids when every image is at the current optimization version", async () => {
		await insertImage("a-current", 2);

		expect(await imageRepository.findOutdatedImageIds(2)).toEqual([]);
	});

	test("returns no ids when the library has no images", async () => {
		expect(await imageRepository.findOutdatedImageIds(2)).toEqual([]);
	});

	test("returns every unversioned image when no image carries a version", async () => {
		await insertImage("a-unversioned", null);
		await insertImage("b-unversioned", null);

		expect(await imageRepository.findOutdatedImageIds(2)).toEqual(["a-unversioned", "b-unversioned"]);
	});

	test("returns no ids when every image is above the current optimization version", async () => {
		await insertImage("a-above-current", 3);

		expect(await imageRepository.findOutdatedImageIds(2)).toEqual([]);
	});
});

describe("imageRepository delete cache invalidation", () => {
	test("a read racing the open delete transaction cannot re-cache the deleted row", async () => {
		const id = "delete-cache-race";
		await db
			.client()
			.insert(schema.images)
			.values({
				id,
				stableKey: `stable-${id}`,
				localPath: "/images/delete-cache-race.webp",
				contentType: "image/webp",
				width: 200,
				height: 300,
			});
		expect(await imageRepository.findForFileRead(id)).toMatchObject({ localPath: "/images/delete-cache-race.webp" });

		let signalDeleteStarted!: () => void;
		const deleteStarted = new Promise<void>((resolve) => {
			signalDeleteStarted = resolve;
		});
		// Created before the transaction, so its continuation runs outside the
		// transaction's async context and reads the still-committed row.
		const racingRead = (async () => {
			await deleteStarted;
			await imageRepository.findForFileRead(id);
		})();

		const originalTransaction = databaseFactory.transaction;
		databaseFactory.transaction = async <T>(
			callback: (tx: DatabaseTransaction) => Promise<T>,
			options?: { immediate?: boolean },
		): Promise<T> =>
			await originalTransaction(async (tx) => {
				const result = await callback(tx);
				signalDeleteStarted();
				await racingRead;
				return result;
			}, options);
		try {
			await imageRepository.deleteAndReturn(id);
		} finally {
			databaseFactory.transaction = originalTransaction;
		}

		expect(await imageRepository.findForFileRead(id)).toBeUndefined();
	});
});
