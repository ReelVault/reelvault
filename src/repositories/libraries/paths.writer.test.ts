import { describe, expect, test } from "bun:test";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { replacePaths } from "./paths.writer";

const db = useTestDatabase();

/** One movie title with a single media file in `lib-1`. */
async function seedLibraryTitle(): Promise<void> {
	const client = db.client();
	await client.insert(schema.libraries).values({ id: "lib-1", name: "Movies", type: "movies" });
	await client.insert(schema.metadata).values({ id: "m-1", stableKey: "m-1", title: "Heat", type: "movie", releaseDate: "1995-12-15" });
	await client.insert(schema.movies).values({ id: "movie-1", stableKey: "movie-1", metadataId: "m-1" });
	await client.insert(schema.mediaFiles).values({
		id: "f-1",
		libraryId: "lib-1",
		metadataId: "m-1",
		movieId: "movie-1",
		fileName: "heat.mkv",
		filePath: "/media/heat.mkv",
	});
}

function storedFolder(metadataId: string): string | null {
	const row = db.sqlite().query("SELECT folder_path AS value FROM metadata WHERE id = ?").get(metadataId) as
		| { value: string | null }
		| undefined;

	return row?.value ?? null;
}

describe("replacePaths folder summary", () => {
	test("a library path edit moves the stored folder of its titles and removing every path clears it", async () => {
		await seedLibraryTitle();

		await replacePaths("lib-1", [{ path: "/media/b" }, { path: "/media/a" }]);
		expect(storedFolder("m-1")).toBe("/media/a");

		await replacePaths("lib-1", [{ path: "/media/b" }]);
		expect(storedFolder("m-1")).toBe("/media/b");

		await replacePaths("lib-1", []);
		expect(storedFolder("m-1")).toBeNull();
	});
});
