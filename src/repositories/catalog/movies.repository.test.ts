import { expect, test } from "bun:test";
import { parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { insertLibraries, insertMediaFiles, insertMetadata, insertMovies } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { moviesRepository } from "./movies.repository";

const db = useTestDatabase();

async function seedFilmWithFile(): Promise<void> {
	const client = db.client();
	await insertLibraries(client, { id: "lib-1", name: "Movies", type: "movies", recognitionStrategy: null });
	await insertMetadata(client, { id: "meta-1", stableKey: "meta-1", title: "Film One", type: "movie", releaseDate: "2001-01-01" });
	await insertMovies(client, { id: "mov-1", stableKey: "mov-1", metadataId: "meta-1" });
	await insertMediaFiles(client, {
		id: "mf-1",
		libraryId: "lib-1",
		metadataId: "meta-1",
		movieId: "mov-1",
		fileName: "one.mkv",
		filePath: "/films/one.mkv",
	});
}

test("a page naming no media files answers only the named fields", async () => {
	await seedFilmWithFile();

	const rows = await moviesRepository.findMany({ fields: parseFields({ fields: "id" }) });
	const film = rows.find((row) => row.id === "mov-1");

	expect(
		Object.keys(film ?? {})
			.toSorted()
			.join(","),
	).toBe("id");
});

test("a page naming media files answers the attached file", async () => {
	await seedFilmWithFile();

	const rows = await moviesRepository.findMany({ fields: parseFields({ fields: "id,mediaFiles" }) });
	const film = rows.find((row) => row.id === "mov-1");

	expect(film?.mediaFiles).toHaveLength(1);
	expect(film?.mediaFiles[0]?.id).toBe("mf-1");
});
