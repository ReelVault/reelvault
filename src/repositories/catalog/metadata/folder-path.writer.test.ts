import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { insertLibraryPaths, insertMediaFiles, insertMetadata } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { backfillFolderPath, findFolderPathDrift, refreshFolderPath } from "./folder-path.writer";

const db = useTestDatabase();

async function insertTitle(id: string): Promise<void> {
	await insertMetadata(db.client(), { id, stableKey: id, title: id, type: "movie", releaseDate: "2020-01-01" });
}

async function insertLibrary(id: string, path: string): Promise<void> {
	await db.client().insert(schema.libraries).values({ id, name: id, type: "movies" });
	await insertLibraryPaths(db.client(), { id: `path-${id}`, libraryId: id, stableKey: `path-${id}`, path });
}

async function insertFile(id: string, libraryId: string, metadataId: string): Promise<void> {
	await db
		.client()
		.insert(schema.movies)
		.values({ id: `movie-${metadataId}`, stableKey: `movie-${metadataId}`, metadataId })
		.onConflictDoNothing();
	await insertMediaFiles(db.client(), {
		id,
		libraryId,
		metadataId,
		movieId: `movie-${metadataId}`,
		fileName: `${id}.mkv`,
		filePath: `/media/${id}.mkv`,
	});
}

function storedFolder(metadataId: string): string | null {
	const row = db.sqlite().query("SELECT folder_path AS value FROM metadata WHERE id = ?").get(metadataId) as
		| { value: string | null }
		| undefined;

	return row?.value ?? null;
}

async function forceStoredFolder(metadataId: string, value: string | null): Promise<void> {
	await db.client().update(schema.metadata).set({ folderPath: value }).where(eq(schema.metadata.id, metadataId));
}

function totalChanges(): number {
	return (db.sqlite().query("SELECT total_changes() AS n").get() as { n: number }).n;
}

describe("refreshFolderPath", () => {
	test("stores the smallest library path of a title linked to several libraries", async () => {
		await insertTitle("m-1");
		await insertLibrary("lib-z", "/media/z");
		await insertLibrary("lib-a", "/media/a");
		await insertFile("f-z", "lib-z", "m-1");
		await insertFile("f-a", "lib-a", "m-1");

		await refreshFolderPath(["m-1"]);

		expect(storedFolder("m-1")).toBe("/media/a");
	});

	test("clears the folder when the only file's library loses its path", async () => {
		await insertTitle("m-1");
		await insertLibrary("lib-1", "/media");
		await insertFile("f-1", "lib-1", "m-1");
		await refreshFolderPath(["m-1"]);

		await db.client().delete(schema.libraryPaths).where(eq(schema.libraryPaths.libraryId, "lib-1"));
		await refreshFolderPath(["m-1"]);

		expect(storedFolder("m-1")).toBeNull();
	});

	test("changes no row when the stored folder already matches the linked files", async () => {
		await insertTitle("m-1");
		await insertLibrary("lib-1", "/media");
		await insertFile("f-1", "lib-1", "m-1");
		await refreshFolderPath(["m-1"]);
		const changesBefore = totalChanges();

		await refreshFolderPath(["m-1"]);

		expect(totalChanges()).toBe(changesBefore);
		expect(storedFolder("m-1")).toBe("/media");
	});
});

describe("backfillFolderPath", () => {
	test("repairs a stale folder and reports it as drift beforehand", async () => {
		await insertTitle("m-stale");
		await insertLibrary("lib-1", "/media");
		await insertFile("f-1", "lib-1", "m-stale");
		await forceStoredFolder("m-stale", "/old");

		expect(await findFolderPathDrift()).toMatchObject({ count: 1, ids: ["m-stale"] });

		await backfillFolderPath();

		expect(storedFolder("m-stale")).toBe("/media");
		expect(await findFolderPathDrift()).toMatchObject({ count: 0 });
	});
});
