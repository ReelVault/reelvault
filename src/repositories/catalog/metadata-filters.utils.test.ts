import { describe, expect, test } from "bun:test";

import type { MetadataResolutionFilter } from "@reelvault/sdk/common";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { buildWhereConditions } from "@/integrations/drizzle-orm/query/parsing/query.parser";

import { explainQueryPlan } from "../../../tests/helpers/query-plan.helper";
import {
	insertGenres,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertMetadataCast,
	insertMovies,
	insertPeople,
	insertPlaybackProgress,
	insertProfiles,
	insertUsers,
} from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import {
	buildContentRatingPolicyFilter,
	type ContentRatingPolicyFilter,
	metadataQueryMap,
	type MetadataRepositoryFilters,
} from "./metadata-filters.utils";

const db = useTestDatabase();

/** A whole-table scan of `metadata` itself (the trigram virtual table's own scan carries its name as a suffix). */
const METADATA_SCAN_PLAN = /\bSCAN metadata\b/;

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

const WATCHED_TITLES = [
	"both",
	"completed-and-zero",
	"fileless",
	"in-progress-only",
	"no-progress",
	"other-profile",
	"watched-only",
	"zero-position",
] as const;

/** One completed title, one started title, and the edge cases each status must exclude. */
async function seedWatchedCatalog(): Promise<void> {
	const client = db.client();
	await insertUsers(client, { id: "user-watched", name: "Viewer", email: "viewer@example.com", emailVerified: true });
	await insertProfiles(client, [
		{ id: "p1", userId: "user-watched", name: "Ann" },
		{ id: "p2", userId: "user-watched", name: "Grace" },
	]);
	await insertLibraries(client, { id: "lib-watched", name: "Watched", type: "movies" });
	await insertMetadata(
		client,
		WATCHED_TITLES.map((id) => ({
			id,
			stableKey: id,
			title: id,
			type: "movie",
			releaseDate: "2020-01-01",
			hasPoster: false,
			latestMediaCreatedAt: new Date(1_000_000),
		})),
	);
	await insertMovies(
		client,
		WATCHED_TITLES.filter((id) => id !== "fileless").map((id) => ({ id: `movie-${id}`, stableKey: id, metadataId: id })),
	);

	const linked = WATCHED_TITLES.filter((id) => id !== "fileless");
	await insertMediaFiles(
		client,
		linked.flatMap((id) => {
			const files = [
				{
					id: `f-${id}`,
					libraryId: "lib-watched",
					metadataId: id,
					movieId: `movie-${id}`,
					fileName: `${id}.mkv`,
					filePath: `/films/${id}.mkv`,
				},
			];
			if (id === "both") {
				files.push({
					id: "f-both-started",
					libraryId: "lib-watched",
					metadataId: id,
					movieId: `movie-${id}`,
					fileName: "both-started.mkv",
					filePath: "/films/both-started.mkv",
				});
			}
			if (id === "completed-and-zero") {
				files.push({
					id: "f-completed-and-zero-started",
					libraryId: "lib-watched",
					metadataId: id,
					movieId: `movie-${id}`,
					fileName: "completed-and-zero-started.mkv",
					filePath: "/films/completed-and-zero-started.mkv",
				});
			}
			return files;
		}),
	);

	await insertPlaybackProgress(client, [
		{ profileId: "p1", mediaFileId: "f-both", position: 100, duration: 100, completed: true },
		{ profileId: "p1", mediaFileId: "f-both-started", position: 40, duration: 100, completed: false },
		{ profileId: "p1", mediaFileId: "f-completed-and-zero", position: 100, duration: 100, completed: true },
		{ profileId: "p1", mediaFileId: "f-completed-and-zero-started", position: 0, duration: 100, completed: false },
		{ profileId: "p1", mediaFileId: "f-in-progress-only", position: 30, duration: 100, completed: false },
		{ profileId: "p1", mediaFileId: "f-zero-position", position: 0, duration: 100, completed: false },
		{ profileId: "p1", mediaFileId: "f-watched-only", position: 100, duration: 100, completed: true },
		{ profileId: "p2", mediaFileId: "f-other-profile", position: 100, duration: 100, completed: true },
	]);
}

describe("watched status filter", () => {
	test("watched returns titles with a completed file", async () => {
		await seedWatchedCatalog();

		expect(await titleIdsFor({ watchedStatus: { profileId: "p1", status: "watched" } })).toEqual([
			"both",
			"completed-and-zero",
			"watched-only",
		]);
	});

	test("in_progress returns titles with a started but unfinished file", async () => {
		await seedWatchedCatalog();

		expect(await titleIdsFor({ watchedStatus: { profileId: "p1", status: "in_progress" } })).toEqual(["both", "in-progress-only"]);
	});

	test("unwatched returns titles without progress for the viewer profile", async () => {
		await seedWatchedCatalog();

		// zero-position has a progress row for p1, so it is not unwatched.
		expect(await titleIdsFor({ watchedStatus: { profileId: "p1", status: "unwatched" } })).toEqual([
			"fileless",
			"no-progress",
			"other-profile",
		]);
	});
});

const RATED_TITLES = [
	{ id: "r-blank", contentRating: "   " },
	{ id: "r-g", contentRating: "G" },
	{ id: "r-padded-pg", contentRating: " PG " },
	{ id: "r-pg", contentRating: "PG" },
	{ id: "r-r", contentRating: "R" },
	{ id: "r-unrated", contentRating: null },
] as const;

async function ratedTitleIds(policy: ContentRatingPolicyFilter): Promise<string[]> {
	const rows = await db
		.client()
		.select({ id: schema.metadata.id })
		.from(schema.metadata)
		.where(buildContentRatingPolicyFilter(policy))
		.orderBy(schema.metadata.id);

	return rows.map((row) => row.id);
}

describe("content rating policy filter", () => {
	async function seedRatedTitles(): Promise<void> {
		await insertMetadata(
			db.client(),
			RATED_TITLES.map(({ id, contentRating }) => ({
				id,
				stableKey: id,
				title: id,
				type: "movie",
				releaseDate: "2020-01-01",
				contentRating,
			})),
		);
	}

	test("a padded stored rating matches the policy value it trims to", async () => {
		await seedRatedTitles();

		expect(await ratedTitleIds({ allowedRatings: ["PG"], includeUnrated: false })).toEqual(["r-padded-pg", "r-pg"]);
	});

	test("a whitespace-only rating counts as unrated, like an empty rating", async () => {
		await seedRatedTitles();

		expect(await ratedTitleIds({ allowedRatings: ["PG"], includeUnrated: true })).toEqual(["r-blank", "r-padded-pg", "r-pg", "r-unrated"]);
	});

	test("an empty allow-list still reaches unrated titles when the policy keeps them", async () => {
		await seedRatedTitles();

		expect(await ratedTitleIds({ allowedRatings: [], includeUnrated: true })).toEqual(["r-blank", "r-unrated"]);
	});
});

describe("title search filter", () => {
	async function seedTitles(): Promise<void> {
		await insertMetadata(db.client(), [
			{
				id: "m-adventurer",
				stableKey: "m-adventurer",
				title: "The Adventurer Returns",
				originalTitle: "Eight Tales",
				type: "movie",
				releaseDate: "2020-01-01",
			},
			{
				id: "m-lowca",
				stableKey: "m-lowca",
				title: "Łowca jeleni",
				type: "movie",
				releaseDate: "2020-01-01",
			},
			{
				id: "m-percent",
				stableKey: "m-percent",
				title: '50% Off_sale "quoted"',
				type: "movie",
				releaseDate: "2020-01-01",
			},
			{
				id: "m-seven",
				stableKey: "m-seven",
				title: "Seven Hundred",
				type: "movie",
				releaseDate: "2020-01-01",
			},
		]);
	}

	test("matches a substring inside a word, across a word boundary, and in the original title", async () => {
		await seedTitles();
		const cases: Array<[string, string[]]> = [
			["vent", ["m-adventurer"]],
			["ight", ["m-adventurer"]],
			["en hu", ["m-seven"]],
			["SEVEN", ["m-seven"]],
		];

		for (const [title, expected] of cases) {
			expect(await titleIdsFor({ title })).toEqual(expected);
		}
	});

	test("matches Polish titles with their diacritics intact", async () => {
		await seedTitles();
		const cases: Array<[string, string[]]> = [
			["łow", ["m-lowca"]],
			["ŁOW", ["m-lowca"]],
			["owca j", ["m-lowca"]],
		];

		for (const [title, expected] of cases) {
			expect(await titleIdsFor({ title })).toEqual(expected);
		}
	});

	test("treats percent signs, underscores and quotes in the term literally", async () => {
		await seedTitles();
		const cases: Array<[string, string[]]> = [
			["50%", ["m-percent"]],
			["ff_sal", ["m-percent"]],
			['"quoted"', ["m-percent"]],
		];

		for (const [title, expected] of cases) {
			expect(await titleIdsFor({ title })).toEqual(expected);
		}
	});

	test("a two-character term still matches as a substring", async () => {
		await seedTitles();

		expect(await titleIdsFor({ title: "Ło" })).toEqual(["m-lowca"]);
		expect(await titleIdsFor({ title: "%" })).toEqual(["m-percent"]);
	});

	test("an exact metadata id matches", async () => {
		await seedTitles();

		expect(await titleIdsFor({ title: "m-seven" })).toEqual(["m-seven"]);
	});

	test("a term of three characters or more seeks the trigram index instead of scanning metadata", async () => {
		await seedTitles();
		const query = db
			.client()
			.select({ id: schema.metadata.id })
			.from(schema.metadata)
			.where(buildWhereConditions({ title: "vent" }, metadataQueryMap.filters))
			.toSQL();
		const plan = db
			.sqlite()
			.query(`EXPLAIN QUERY PLAN ${query.sql}`)
			.all(...query.params.map(String))
			.map((row) => String((row as { detail: unknown }).detail))
			.join(" ");

		expect(plan).toContain("metadata_title_trigram");
		expect(plan).not.toMatch(METADATA_SCAN_PLAN);
	});
});

/**
 * The relation-filter shape is a measured decision, not a semantic one: both
 * shapes return the same rows. These plans pin which shape each filter keeps,
 * so flipping one back without new numbers fails the build.
 */
describe("relation filter shape", () => {
	function planFor(filter: MetadataRepositoryFilters): string {
		const query = db
			.client()
			.select({ id: schema.metadata.id })
			.from(schema.metadata)
			.where(buildWhereConditions(filter, metadataQueryMap.filters))
			.orderBy(schema.metadata.titleKey, schema.metadata.id)
			.limit(24)
			.toSQL();

		return explainQueryPlan(db.sqlite(), query.sql, query.params);
	}

	async function seedRelationRows(): Promise<void> {
		await seedCatalog();
		const client = db.client();
		await insertGenres(client, { id: "g-1", stableKey: "drama", name: "Drama" });
		await client.insert(schema.metadataGenres).values([
			{ metadataId: "m-other", genreId: "g-1" },
			{ metadataId: "m-480", genreId: "g-1" },
		]);
		await insertPeople(client, { id: "p-1", stableKey: "p-1", name: "Person One" });
		await insertMetadataCast(client, { metadataId: "m-other", personId: "p-1", role: "actor" });
	}

	test("a genre filter probes the junction per row instead of materializing it", async () => {
		await seedRelationRows();

		const plan = planFor({ genreIds: "g-1" });
		expect(plan).toContain("metadata_genres EXISTS");
		expect(plan).not.toContain("LIST SUBQUERY");
	});

	test("a library filter probes media files per row instead of materializing them", async () => {
		await seedRelationRows();

		const plan = planFor({ libraryIds: "lib-1" });
		expect(plan).toContain("media_files EXISTS");
		expect(plan).not.toContain("LIST SUBQUERY");
	});

	test("a cast filter keeps the materialized list", async () => {
		await seedRelationRows();

		expect(planFor({ castIds: "p-1" })).toContain("LIST SUBQUERY");
	});

	test("a watched filter keeps the materialized list", async () => {
		await seedWatchedCatalog();

		expect(planFor({ watchedStatus: { profileId: "p1", status: "watched" } })).toContain("LIST SUBQUERY");
	});

	test("an unwatched filter keeps the materialized NOT IN list", async () => {
		await seedWatchedCatalog();

		expect(planFor({ watchedStatus: { profileId: "p1", status: "unwatched" } })).toContain("LIST SUBQUERY");
	});
});
