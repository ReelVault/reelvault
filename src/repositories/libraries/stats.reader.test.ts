import { expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertLibraries, insertLibraryPaths, insertMediaFiles, insertMetadata, insertMovies } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { createLibraryStatsCaches } from "./libraries-tables.utils";
import { librariesRepository } from "./libraries.repository";
import { enrichPathsWithStats } from "./stats.reader";

const db = useTestDatabase();

async function seedMultiPathLibrary(stem: string) {
	const client = db.client();
	const libraryId = `lib-${stem}`;
	const rootPathId = `path-${stem}-root`;
	const nestedPathId = `path-${stem}-nested`;
	await insertLibraries(client, { id: libraryId, name: "Multi", type: "movies", recognitionStrategy: null });
	await insertLibraryPaths(client, [
		{ id: rootPathId, libraryId, stableKey: `${libraryId}:root`, path: "/media" },
		{ id: nestedPathId, libraryId, stableKey: `${libraryId}:nested`, path: "/media/nested/" },
	]);

	const files = [
		{ stem: "nested-a", filePath: "/media/nested/a.mkv", size: 100 },
		{ stem: "nested-b", filePath: "/media/nested/deep/b.mkv", size: 200 },
		{ stem: "root", filePath: "/media/root.mkv", size: 300 },
		{ stem: "other", filePath: "/media/other/c.mkv", size: 400 },
		{ stem: "sneaky", filePath: "/media2/sneaky.mkv", size: 500 },
		{ stem: "windows", filePath: String.raw`\media\nested\win.mkv`, size: 600 },
	];
	for (const file of files) {
		const key = `${stem}-${file.stem}`;
		await insertMetadata(client, {
			id: `meta-${key}`,
			stableKey: `meta-${key}`,
			title: file.stem,
			type: "movie",
			releaseDate: "2001-01-01",
		});
		await insertMovies(client, { id: `mov-${key}`, stableKey: `mov-${key}`, metadataId: `meta-${key}` });
		await insertMediaFiles(client, {
			id: `mf-${key}`,
			libraryId,
			metadataId: `meta-${key}`,
			movieId: `mov-${key}`,
			fileName: `${file.stem}.mkv`,
			filePath: file.filePath,
			size: file.size,
		});
	}

	return { libraryId, rootPathId, nestedPathId };
}

test("multi-path libraries count each file under its longest matching path", async () => {
	const { libraryId, rootPathId, nestedPathId } = await seedMultiPathLibrary("stats-multi");
	const client = db.client();

	const rawPaths = await client.select().from(schema.libraryPaths);
	const enriched = await enrichPathsWithStats(
		createLibraryStatsCaches(),
		[libraryId],
		rawPaths,
		new Map([[libraryId, { totalMediaFiles: 6, totalSize: 2_100 }]]),
	);

	const byId = new Map((enriched.get(libraryId) ?? []).map((path) => [path.id, path]));

	expect(byId.get(nestedPathId)).toMatchObject({ fileCount: 3, totalSize: 900 });
	expect(byId.get(rootPathId)).toMatchObject({ fileCount: 2, totalSize: 700 });
});

test("findWithPaths with skipStats answers zero counts while the default read counts the files", async () => {
	const { libraryId, rootPathId, nestedPathId } = await seedMultiPathLibrary("stats-skip");

	const skipped = await librariesRepository.findWithPaths(libraryId, undefined, { skipStats: true });

	expect(skipped?.totalMediaFiles).toBe(0);
	expect(skipped?.totalSize).toBe(0);
	expect(skipped?.paths.map((path) => [path.id, path.fileCount, path.totalSize]).toSorted()).toEqual([
		[nestedPathId, 0, 0],
		[rootPathId, 0, 0],
	]);

	const counted = await librariesRepository.findWithPaths(libraryId);

	expect(counted?.totalMediaFiles).toBe(6);
	expect(counted?.totalSize).toBe(2_100);
	const byId = new Map((counted?.paths ?? []).map((path) => [path.id, path]));
	expect(byId.get(nestedPathId)).toMatchObject({ fileCount: 3, totalSize: 900 });
	expect(byId.get(rootPathId)).toMatchObject({ fileCount: 2, totalSize: 700 });
});

test("a path that owns no files is cached at zero, so the next enrichment does not rescan the library", async () => {
	const { libraryId, rootPathId, nestedPathId } = await seedMultiPathLibrary("stats-emptycache");
	const client = db.client();
	const emptyPathId = "path-stats-emptycache-empty";
	await insertLibraryPaths(client, [{ id: emptyPathId, libraryId, stableKey: `${libraryId}:empty`, path: "/media/empty" }]);
	const rawPaths = await client.select().from(schema.libraryPaths);
	const caches = createLibraryStatsCaches();
	const libraryStats = new Map([[libraryId, { totalMediaFiles: 6, totalSize: 2_100 }]]);

	const first = await enrichPathsWithStats(caches, [libraryId], rawPaths, libraryStats);
	const firstById = new Map((first.get(libraryId) ?? []).map((path) => [path.id, path]));
	expect(firstById.get(emptyPathId)).toMatchObject({ fileCount: 0, totalSize: 0 });

	await insertMetadata(client, {
		id: "meta-emptycache-new",
		stableKey: "meta-emptycache-new",
		title: "new",
		type: "movie",
		releaseDate: "2001-01-01",
	});
	await insertMovies(client, { id: "mov-emptycache-new", stableKey: "mov-emptycache-new", metadataId: "meta-emptycache-new" });
	await insertMediaFiles(client, {
		id: "mf-emptycache-new",
		libraryId,
		metadataId: "meta-emptycache-new",
		movieId: "mov-emptycache-new",
		fileName: "new.mkv",
		filePath: "/media/empty/new.mkv",
		size: 700,
	});

	const second = await enrichPathsWithStats(caches, [libraryId], rawPaths, libraryStats);
	const secondById = new Map((second.get(libraryId) ?? []).map((path) => [path.id, path]));

	expect(secondById.get(emptyPathId)).toMatchObject({ fileCount: 0, totalSize: 0 });
	expect(secondById.get(nestedPathId)).toMatchObject({ fileCount: 3, totalSize: 900 });
	expect(secondById.get(rootPathId)).toMatchObject({ fileCount: 2, totalSize: 700 });
});
