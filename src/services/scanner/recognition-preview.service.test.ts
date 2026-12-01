import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { previewRecognitionChanges, RECOGNITION_PREVIEW_LIMIT } from "./recognition-preview.service";

const db = useTestDatabase();
let strategy = "auto";

mockModuleWithRealExports("@/services/policies/library-policy.service", {
	resolveRecognitionStrategy: () => Promise.resolve(strategy),
});

afterAll(() => {
	restoreModuleMocks();
});

beforeEach(() => {
	strategy = "auto";
});

interface SeedInput {
	readonly filePath: string;
	readonly title: string;
	readonly year: string;
	readonly type?: "movie" | "tv_show" | undefined;
}

let nextId = 0;

async function seedLibrary(type: "movies" | "tv_shows" = "movies"): Promise<string> {
	const [library] = await db
		.client()
		.insert(schema.libraries)
		.values({ name: `Preview ${++nextId}`, type })
		.returning({ id: schema.libraries.id });
	if (!library) throw new Error("Expected a library row");

	return library.id;
}

async function seedFile(libraryId: string, input: SeedInput): Promise<void> {
	const id = `preview-file-${++nextId}`;
	const client = db.client();
	const [metadata] = await client
		.insert(schema.metadata)
		.values({
			id,
			stableKey: id,
			title: input.title,
			type: input.type ?? "movie",
			releaseDate: input.year,
		})
		.returning({ id: schema.metadata.id });
	if (!metadata) throw new Error("Expected a metadata row");
	let movieId: string | undefined;
	let episodeId: string | undefined;
	if (input.type === "tv_show") {
		const [season] = await client
			.insert(schema.seasons)
			.values({ stableKey: `${id}-s1`, metadataId: metadata.id, seasonNumber: 1 })
			.returning({ id: schema.seasons.id });
		if (!season) throw new Error("Expected a season row");
		const [episode] = await client
			.insert(schema.episodes)
			.values({ stableKey: `${id}-s1e1`, seasonId: season.id, episodeNumber: 1 })
			.returning({ id: schema.episodes.id });
		if (!episode) throw new Error("Expected an episode row");
		episodeId = episode.id;
	} else {
		const [movie] = await client
			.insert(schema.movies)
			.values({ stableKey: id, metadataId: metadata.id })
			.returning({ id: schema.movies.id });
		if (!movie) throw new Error("Expected a movie row");
		movieId = movie.id;
	}
	await client.insert(schema.mediaFiles).values({
		libraryId,
		metadataId: metadata.id,
		movieId,
		episodeId,
		filePath: input.filePath,
		fileName: input.filePath.slice(input.filePath.lastIndexOf("/") + 1),
	});
}

describe("previewRecognitionChanges", () => {
	test("reports the catalog identity against the proposed identity without changing rows", async () => {
		const libraryId = await seedLibrary();
		await seedFile(libraryId, { filePath: "/media/Movies/Avatar (2009)/Avatar (2009).mkv", title: "Avatar", year: "2009-01-01" });
		await seedFile(libraryId, {
			filePath: "/media/Movies/Matrix (1999)/Matrix (1999).mkv",
			title: "Catalog Title",
			year: "2020-01-01",
		});
		await seedFile(libraryId, { filePath: "/other/Outside (2005)/Outside (2005).mkv", title: "Outside", year: "2005-01-01" });
		const rowsBefore = await db.client().select({ id: schema.mediaFiles.id }).from(schema.mediaFiles);

		const preview = await previewRecognitionChanges({ libraryId, paths: ["/media/Movies"] });

		expect(preview).toEqual([
			{
				filePath: "/media/Movies/Matrix (1999)/Matrix (1999).mkv",
				currentIdentity: { type: "movie", title: "Catalog Title", year: 2020, season: undefined, episode: undefined },
				proposedIdentity: { type: "movie", title: "Matrix", year: 1999, season: undefined, episode: undefined, episodeEnd: undefined },
				changed: true,
			},
			{
				filePath: "/media/Movies/Avatar (2009)/Avatar (2009).mkv",
				currentIdentity: { type: "movie", title: "Avatar", year: 2009, season: undefined, episode: undefined },
				proposedIdentity: { type: "movie", title: "Avatar", year: 2009, season: undefined, episode: undefined, episodeEnd: undefined },
				changed: false,
			},
		]);
		expect(preview.some((entry) => entry.filePath === "/other/Outside (2005)/Outside (2005).mkv")).toBeFalse();
		expect(await db.client().select({ id: schema.mediaFiles.id }).from(schema.mediaFiles)).toEqual(rowsBefore);
	});

	test("uses the resolved strategy for the proposed identity", async () => {
		const libraryId = await seedLibrary("tv_shows");
		await seedFile(libraryId, {
			filePath: "/media/Series/Breaking Bad (2008)/Season 02/S02E01.mkv",
			title: "Breaking Bad",
			year: "2008-01-01",
			type: "tv_show",
		});
		strategy = "name_only";

		const preview = await previewRecognitionChanges({ libraryId, paths: ["/media/Series"] });

		expect(preview).toEqual([
			{
				filePath: "/media/Series/Breaking Bad (2008)/Season 02/S02E01.mkv",
				currentIdentity: { type: "tv_show", title: "Breaking Bad", year: 2008, season: 1, episode: 1 },
				proposedIdentity: {
					type: "movie",
					title: "S02E01",
					year: undefined,
					season: 2,
					episode: 1,
					episodeEnd: undefined,
				},
				changed: true,
			},
		]);
	});

	test("an explicit candidate strategy previews a change before the policy is applied", async () => {
		const libraryId = await seedLibrary("tv_shows");
		await seedFile(libraryId, {
			filePath: "/media/Series/Breaking Bad (2008)/Season 02/S02E01.mkv",
			title: "Breaking Bad",
			year: "2008-01-01",
			type: "tv_show",
		});
		// The stored policy still resolves to the unchanged `auto` strategy.
		strategy = "auto";

		const preview = await previewRecognitionChanges({ libraryId, paths: [], strategy: "name_only" });

		expect(preview).toEqual([
			{
				filePath: "/media/Series/Breaking Bad (2008)/Season 02/S02E01.mkv",
				currentIdentity: { type: "tv_show", title: "Breaking Bad", year: 2008, season: 1, episode: 1 },
				proposedIdentity: { type: "movie", title: "S02E01", year: undefined, season: 2, episode: 1, episodeEnd: undefined },
				changed: true,
			},
		]);
	});

	test("caps the preview at the bounded result limit", async () => {
		const libraryId = await seedLibrary();
		for (let index = 0; index <= RECOGNITION_PREVIEW_LIMIT; index++) {
			await seedFile(libraryId, {
				filePath: `/media/Movies/Movie ${index} (200${index % 10})/Movie ${index} (200${index % 10}).mkv`,
				title: `Movie ${index}`,
				year: `200${index % 10}-01-01`,
			});
		}

		const preview = await previewRecognitionChanges({ libraryId, paths: [] });

		expect(preview).toHaveLength(200);
	});
});
