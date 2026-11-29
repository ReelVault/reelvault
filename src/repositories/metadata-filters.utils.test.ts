import { describe, expect, test } from "bun:test";
import { MetadataFiltersSchema, type MetadataResolutionFilter, MetadataSortingSchema } from "@reelvault/sdk/common";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { buildWhereConditions } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { checkQueryMapCompleteness } from "../../tests/helpers/filter-map.helper";
import { insertLibraries, insertMediaFiles, insertMetadata, insertMovies } from "../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../tests/helpers/test-database.helper";
import { type MetadataRepositoryFilters, metadataQueryMap } from "./metadata-filters.utils";

const db = useTestDatabase();

describe("metadataQueryMap", () => {
	test("leaves no metadata filter or sort key without a query-map entry", () => {
		expect(
			checkQueryMapCompleteness({ filters: MetadataFiltersSchema, sorting: MetadataSortingSchema, queryMap: metadataQueryMap }),
		).toEqual({ missingFilters: [], missingSorts: [], extraFilters: [], extraSorts: [] });
	});
});

/** Heights 360/700/2160 and mixed-case codes exercise the bucket edges and the lower-case comparison. */
async function seedCatalog(): Promise<void> {
	const client = db.client();
	await insertLibraries(client, { id: "lib-1", name: "Films", type: "movies" });
	await insertMetadata(client, [
		{
			id: "m-other",
			stableKey: "m-other",
			title: "Other",
			type: "movie",
			releaseDate: "2001-01-01",
			hasPoster: false,
			latestMediaCreatedAt: new Date(1_000_000),
		},
		{
			id: "m-480",
			stableKey: "m-480",
			title: "Four Eighty",
			type: "movie",
			releaseDate: "2002-01-01",
			hasPoster: false,
			latestMediaCreatedAt: new Date(2_000_000),
		},
		{
			id: "m-700",
			stableKey: "m-700",
			title: "Seven Hundred",
			type: "movie",
			releaseDate: "2003-01-01",
			hasPoster: false,
			latestMediaCreatedAt: new Date(3_000_000),
		},
		{
			id: "m-720",
			stableKey: "m-720",
			title: "Seven Twenty",
			type: "movie",
			releaseDate: "2004-01-01",
			hasPoster: false,
			latestMediaCreatedAt: new Date(4_000_000),
		},
		{
			id: "m-1080",
			stableKey: "m-1080",
			title: "Ten Eighty",
			type: "movie",
			releaseDate: "2005-01-01",
			hasPoster: false,
			latestMediaCreatedAt: new Date(5_000_000),
		},
		{
			id: "m-2160",
			stableKey: "m-2160",
			title: "Twenty Sixteen",
			type: "movie",
			releaseDate: "2006-01-01",
			hasPoster: true,
			latestMediaCreatedAt: new Date(6_000_000),
		},
		{
			id: "m-multi",
			stableKey: "m-multi",
			title: "Multi Stream",
			type: "movie",
			releaseDate: "2007-01-01",
			hasPoster: true,
			latestMediaCreatedAt: new Date(7_000_000),
		},
	]);
	await insertMovies(
		client,
		["m-other", "m-480", "m-700", "m-720", "m-1080", "m-2160", "m-multi"].map((id) => ({
			id: `movie-${id}`,
			stableKey: id,
			metadataId: id,
		})),
	);
	await insertMediaFiles(
		client,
		["m-other", "m-480", "m-700", "m-720", "m-1080", "m-2160", "m-multi"].map((id) => ({
			id: `f-${id}`,
			libraryId: "lib-1",
			metadataId: id,
			movieId: `movie-${id}`,
			fileName: `${id}.mkv`,
			filePath: `/films/${id}.mkv`,
		})),
	);
	await client.insert(schema.mediaFileVideoStreams).values([
		{ mediaFileId: "f-m-other", index: 0, codecName: "h264", width: 640, height: 360 },
		{ mediaFileId: "f-m-480", index: 0, codecName: "h264", width: 854, height: 480 },
		{ mediaFileId: "f-m-700", index: 0, codecName: "h264", width: 1280, height: 700 },
		{ mediaFileId: "f-m-720", index: 0, codecName: "h264", width: 1280, height: 720 },
		{ mediaFileId: "f-m-1080", index: 0, codecName: "h264", width: 1920, height: 1080 },
		{ mediaFileId: "f-m-2160", index: 0, codecName: "hevc", width: 3840, height: 2160 },
		{ mediaFileId: "f-m-multi", index: 0, codecName: "h264", width: 854, height: 480 },
		{ mediaFileId: "f-m-multi", index: 1, codecName: "h264", width: 1920, height: 1080 },
	]);
	await client.insert(schema.mediaFileAudioStreams).values([
		{ mediaFileId: "f-m-other", index: 0, codecName: "aac", channels: 2, language: "EN" },
		{ mediaFileId: "f-m-480", index: 0, codecName: "aac", channels: 2, language: "de" },
		{ mediaFileId: "f-m-700", index: 0, codecName: "aac", channels: 2, language: "en" },
		{ mediaFileId: "f-m-720", index: 0, codecName: "aac", channels: 2, language: "en" },
		{ mediaFileId: "f-m-1080", index: 0, codecName: "aac", channels: 2, language: "EN" },
		{ mediaFileId: "f-m-2160", index: 0, codecName: "aac", channels: 6, language: "fr" },
		{ mediaFileId: "f-m-multi", index: 0, codecName: "aac", channels: 2, language: "en" },
	]);
	await client.insert(schema.subtitles).values([
		{ mediaFileId: "f-m-other", language: "PL", format: "srt", type: "external", filePath: "/films/m-other.pl.srt" },
		{ mediaFileId: "f-m-480", language: "fr", format: "srt", type: "external", filePath: "/films/m-480.fr.srt" },
		{ mediaFileId: "f-m-700", language: "en", format: "srt", type: "external", filePath: "/films/m-700.en.srt" },
		{ mediaFileId: "f-m-720", language: "en", format: "srt", type: "external", filePath: "/films/m-720.en.srt" },
		{ mediaFileId: "f-m-1080", language: "de", format: "srt", type: "external", filePath: "/films/m-1080.de.srt" },
		{ mediaFileId: "f-m-2160", language: "pl", format: "srt", type: "external", filePath: "/films/m-2160.pl.srt" },
		{ mediaFileId: "f-m-multi", language: "pl", format: "srt", type: "external", filePath: "/films/m-multi.pl.srt" },
	]);
}

async function titleIdsFor(filters: MetadataRepositoryFilters): Promise<string[]> {
	const rows = await db
		.client()
		.select({ id: schema.metadata.id })
		.from(schema.metadata)
		.where(buildWhereConditions(filters, metadataQueryMap.filters))
		.orderBy(schema.metadata.id);

	return rows.map((row) => row.id);
}

describe("metadata stream filters", () => {
	test("resolution buckets select the heights the facet reports", async () => {
		await seedCatalog();
		const cases: Array<[MetadataResolutionFilter, string[]]> = [
			["480p", ["m-480", "m-700", "m-multi"]],
			["720p", ["m-720"]],
			["1080p", ["m-1080", "m-multi"]],
			["2160p", ["m-2160"]],
			["other", ["m-other"]],
		];

		for (const [resolution, expected] of cases) {
			expect(await titleIdsFor({ resolution })).toEqual(expected);
		}
	});

	test("audioLanguage narrows titles to files with a matching audio stream", async () => {
		await seedCatalog();

		expect(await titleIdsFor({ audioLanguage: "de" })).toEqual(["m-480"]);
	});

	test("subtitleLanguage narrows titles to files with a matching subtitle", async () => {
		await seedCatalog();

		expect(await titleIdsFor({ subtitleLanguage: "fr" })).toEqual(["m-480"]);
	});

	test("audioLanguage matches uppercase stream and requested codes", async () => {
		await seedCatalog();
		const expected = ["m-1080", "m-700", "m-720", "m-multi", "m-other"];

		expect(await titleIdsFor({ audioLanguage: "en" })).toEqual(expected);
		expect(await titleIdsFor({ audioLanguage: "EN" })).toEqual(expected);
	});

	test("subtitleLanguage matches uppercase stream and requested codes", async () => {
		await seedCatalog();
		const expected = ["m-2160", "m-multi", "m-other"];

		expect(await titleIdsFor({ subtitleLanguage: "pl" })).toEqual(expected);
		expect(await titleIdsFor({ subtitleLanguage: "PL" })).toEqual(expected);
	});

	test("combined stream filters require every condition on the same title", async () => {
		await seedCatalog();

		expect(await titleIdsFor({ resolution: "1080p", audioLanguage: "en", subtitleLanguage: "pl" })).toEqual(["m-multi"]);
	});

	test("stream filters combine with non-stream filters", async () => {
		await seedCatalog();

		expect(await titleIdsFor({ resolution: "480p", hasPoster: true })).toEqual(["m-multi"]);
		expect(await titleIdsFor({ audioLanguage: "en", hasPoster: true })).toEqual(["m-multi"]);
	});
});
