import { expect, test } from "bun:test";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { insertLibraries, insertLibraryPaths, insertMediaFiles, insertMetadata, insertMovies } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { createLibraryStatsCaches } from "./libraries-tables.utils";
import { enrichPathsWithStats } from "./stats.reader";

const db = useTestDatabase();

test("multi-path libraries count each file under its longest matching path", async () => {
	const client = db.client();
	await insertLibraries(client, { id: "lib-stats-multi", name: "Multi", type: "movies", recognitionStrategy: null });
	await insertLibraryPaths(client, [
		{ id: "path-root", libraryId: "lib-stats-multi", stableKey: "lib-stats-multi:root", path: "/media" },
		{ id: "path-nested", libraryId: "lib-stats-multi", stableKey: "lib-stats-multi:nested", path: "/media/nested/" },
	]);

	const files = [
		{ id: "mf-nested-a", filePath: "/media/nested/a.mkv", size: 100 },
		{ id: "mf-nested-b", filePath: "/media/nested/deep/b.mkv", size: 200 },
		{ id: "mf-root", filePath: "/media/root.mkv", size: 300 },
		{ id: "mf-other", filePath: "/media/other/c.mkv", size: 400 },
		{ id: "mf-sneaky", filePath: "/media2/sneaky.mkv", size: 500 },
		{ id: "mf-windows", filePath: String.raw`\media\nested\win.mkv`, size: 600 },
	];
	for (const file of files) {
		const stem = file.id.slice("mf-".length);
		await insertMetadata(client, { id: `meta-${stem}`, stableKey: `meta-${stem}`, title: stem, type: "movie", releaseDate: "2001-01-01" });
		await insertMovies(client, { id: `mov-${stem}`, stableKey: `mov-${stem}`, metadataId: `meta-${stem}` });
		await insertMediaFiles(client, {
			id: file.id,
			libraryId: "lib-stats-multi",
			metadataId: `meta-${stem}`,
			movieId: `mov-${stem}`,
			fileName: `${stem}.mkv`,
			filePath: file.filePath,
			size: file.size,
		});
	}

	const rawPaths = await client.select().from(schema.libraryPaths);
	const enriched = await enrichPathsWithStats(
		createLibraryStatsCaches(),
		["lib-stats-multi"],
		rawPaths,
		new Map([["lib-stats-multi", { totalMediaFiles: 6, totalSize: 2_100 }]]),
	);

	const byId = new Map((enriched.get("lib-stats-multi") ?? []).map((path) => [path.id, path]));

	expect(byId.get("path-nested")).toMatchObject({ fileCount: 3, totalSize: 900 });
	expect(byId.get("path-root")).toMatchObject({ fileCount: 2, totalSize: 700 });
});
