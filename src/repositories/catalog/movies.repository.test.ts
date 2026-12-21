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

const TIED_AT = new Date(1_700_000_000_000);

async function seedTiedFilms(): Promise<void> {
	const client = db.client();
	await insertLibraries(client, {
		id: "lib-1",
		name: "Movies",
		type: "movies",
		recognitionStrategy: null,
		createdAt: TIED_AT,
		updatedAt: TIED_AT,
	});
	await insertMetadata(client, [
		{
			id: "meta-1",
			stableKey: "meta-1",
			title: "Film One",
			type: "movie",
			releaseDate: "2001-01-01",
			createdAt: TIED_AT,
			updatedAt: TIED_AT,
		},
		{
			id: "meta-2",
			stableKey: "meta-2",
			title: "Film Two",
			type: "movie",
			releaseDate: "2002-01-01",
			createdAt: TIED_AT,
			updatedAt: TIED_AT,
		},
	]);
	await insertMovies(client, [
		{ id: "mov-1", stableKey: "mov-1", metadataId: "meta-1", createdAt: TIED_AT, updatedAt: TIED_AT },
		{ id: "mov-2", stableKey: "mov-2", metadataId: "meta-2", createdAt: TIED_AT, updatedAt: TIED_AT },
	]);
	await insertMediaFiles(client, [
		{
			id: "mf-1",
			libraryId: "lib-1",
			metadataId: "meta-1",
			movieId: "mov-1",
			fileName: "one.mkv",
			filePath: "/films/one.mkv",
			createdAt: TIED_AT,
			updatedAt: TIED_AT,
		},
		{
			id: "mf-2",
			libraryId: "lib-1",
			metadataId: "meta-2",
			movieId: "mov-2",
			fileName: "two.mkv",
			filePath: "/films/two.mkv",
			createdAt: TIED_AT,
			updatedAt: TIED_AT,
		},
	]);
}

test("a cursor page answers the tied movie after the cursor with its file and no next cursor", async () => {
	await seedTiedFilms();

	const page = await moviesRepository.findPage({ limit: 1, cursor: "eyJ2IjoxLCJpZCI6Im1vdi0yIn0" });

	expect(page.data.map((row) => row.id)).toEqual(["mov-1"]);
	expect(page.data[0]?.mediaFiles.map((file) => file.id)).toEqual(["mf-1"]);
	expect(page.hasMore).toBe(false);
	expect(page.nextCursor).toBeUndefined();
});

test("a page naming media files answers the attached file", async () => {
	await seedFilmWithFile();

	const rows = await moviesRepository.findMany({ fields: parseFields({ fields: "id,mediaFiles" }) });
	const film = rows.find((row) => row.id === "mov-1");

	expect(film?.mediaFiles).toHaveLength(1);
	expect(film?.mediaFiles[0]?.id).toBe("mf-1");
});
