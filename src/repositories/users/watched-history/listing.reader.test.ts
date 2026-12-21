import { beforeEach, describe, expect, test } from "bun:test";

import { and, eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { buildWhereConditions } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { explainQueryPlan } from "../../../../tests/helpers/query-plan.helper";
import {
	insertEpisodes,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertMovies,
	insertProfiles,
	insertSeasons,
	insertUsers,
	insertWatchedHistory,
} from "../../../../tests/helpers/rows.fixture";
import { SEARCH_TITLE_ROWS } from "../../../../tests/helpers/search-titles.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { findWatchedPage, findWatchedWithMedia, watchedHistoryQueryMap, type WatchedHistoryRepositoryFilters } from "./listing.reader";

const db = useTestDatabase();
const WATCHED_AT = new Date("2026-11-01T20:00:00.000Z");

beforeEach(async () => {
	clearCountCache();
	await insertUsers(db.client(), { id: "user-1", name: "Ada", email: "ada@example.test", emailVerified: true });
	await insertProfiles(db.client(), { id: "profile-1", userId: "user-1", name: "Main" });
});

/** Three plays with the same timestamp, so only the id tiebreaker can order them. */
async function seedTiedHistory(): Promise<void> {
	for (const id of ["h-a", "h-b", "h-c"]) {
		const fileId = await insertMovieMediaFile(db.client(), `/media/${id}.mkv`, id);
		await db.client().insert(schema.watchedHistory).values({
			id,
			profileId: "profile-1",
			mediaFileId: fileId,
			watchedAt: WATCHED_AT,
			durationWatched: 600,
			isFullWatch: true,
		});
	}
}

describe("watched-history page ordering", () => {
	test("a descending page orders equal timestamps by descending id", async () => {
		await seedTiedHistory();

		const rows = await findWatchedWithMedia("profile-1", { limit: 10, sortBy: "watchedAt", sortOrder: "desc" });

		expect(rows.map((row) => row.history.id)).toEqual(["h-c", "h-b", "h-a"]);
	});

	test("an ascending page orders equal timestamps by ascending id", async () => {
		await seedTiedHistory();

		const rows = await findWatchedWithMedia("profile-1", { limit: 10, sortBy: "watchedAt", sortOrder: "asc" });

		expect(rows.map((row) => row.history.id)).toEqual(["h-a", "h-b", "h-c"]);
	});

	test("a cursor page continues after the last row without repeating it", async () => {
		await seedTiedHistory();

		const firstPage = await findWatchedPage("profile-1", { limit: 2, sortBy: "watchedAt", sortOrder: "desc" });
		const secondPage = await findWatchedPage("profile-1", {
			limit: 2,
			sortBy: "watchedAt",
			sortOrder: "desc",
			cursor: firstPage.nextCursor,
		});

		expect(firstPage.data.map((row) => row.id)).toEqual(["h-c", "h-b"]);
		expect(secondPage.data.map((row) => row.id)).toEqual(["h-a"]);
	});
});

describe("watched-history date bounds", () => {
	async function seedDayBoundaryPlays(): Promise<void> {
		const finalDayFile = await insertMovieMediaFile(db.client(), "/media/final-day.mkv", "m-final-day");
		const nextDayFile = await insertMovieMediaFile(db.client(), "/media/next-day.mkv", "m-next-day");
		await db
			.client()
			.insert(schema.watchedHistory)
			.values([
				{
					id: "h-final-day",
					profileId: "profile-1",
					mediaFileId: finalDayFile,
					watchedAt: new Date("2024-01-31T23:59:59.000Z"),
					durationWatched: 600,
					isFullWatch: true,
				},
				{
					id: "h-next-day",
					profileId: "profile-1",
					mediaFileId: nextDayFile,
					watchedAt: new Date("2024-02-01T00:00:00.000Z"),
					durationWatched: 600,
					isFullWatch: true,
				},
			]);
	}

	test("a date-only watchedAtTo includes the final day and excludes the next midnight", async () => {
		await seedDayBoundaryPlays();

		const page = await findWatchedPage("profile-1", { watchedAtTo: "2024-01-31", limit: 10 });

		expect(page.data.map((row) => row.id)).toEqual(["h-final-day"]);
		expect(page.total).toBe(1);
	});

	test("a full watchedAtTo timestamp keeps its exact bound", async () => {
		await seedDayBoundaryPlays();

		const before = await findWatchedPage("profile-1", { watchedAtTo: "2024-01-31T23:59:58.000Z", limit: 10 });
		const exact = await findWatchedPage("profile-1", { watchedAtTo: "2024-01-31T23:59:59.000Z", limit: 10 });

		expect(before.data).toEqual([]);
		expect(exact.data.map((row) => row.id)).toEqual(["h-final-day"]);
	});

	test("an unparsable watchedAtTo is rejected", async () => {
		await seedDayBoundaryPlays();

		await expect(findWatchedPage("profile-1", { watchedAtTo: "not-a-date", limit: 10 })).rejects.toMatchObject({
			category: "validation",
			code: "validation.invalid_date",
		});
	});
});

interface PlaySeed {
	id: string;
	metadataId: string;
	watchedAt: string;
	profileId?: string;
	isFullWatch?: boolean;
}

/** Movie and series titles plus one original title: the columns `metadata_fts` indexes. */
async function seedSearchTitles(): Promise<void> {
	const client = db.client();
	await insertLibraries(client, { id: "lib-search", name: "Search", type: "movies" });
	await insertMetadata(client, SEARCH_TITLE_ROWS);
	await insertMovies(
		client,
		["m-star-voyage", "m-starfall", "m-harbor"].map((metadataId) => ({
			id: `movie-${metadataId}`,
			stableKey: metadataId,
			metadataId,
		})),
	);
	await insertSeasons(client, {
		id: "season-m-star-series",
		stableKey: "m-star-series-s1",
		metadataId: "m-star-series",
		seasonNumber: 1,
	});
	await insertEpisodes(client, {
		id: "episode-m-star-series",
		stableKey: "m-star-series-s1e1",
		seasonId: "season-m-star-series",
		episodeNumber: 1,
		title: "Pilot",
	});
	await insertMediaFiles(client, [
		...["m-star-voyage", "m-starfall", "m-harbor"].map((metadataId) => ({
			id: `f-${metadataId}`,
			libraryId: "lib-search",
			metadataId,
			movieId: `movie-${metadataId}`,
			fileName: `${metadataId}.mkv`,
			filePath: `/media/${metadataId}.mkv`,
		})),
		{
			id: "f-m-star-series",
			libraryId: "lib-search",
			metadataId: "m-star-series",
			episodeId: "episode-m-star-series",
			fileName: "m-star-series.mkv",
			filePath: "/media/m-star-series.mkv",
		},
	]);
}

async function seedPlays(plays: readonly PlaySeed[]): Promise<void> {
	await insertWatchedHistory(
		db.client(),
		plays.map((play) => ({
			id: play.id,
			profileId: play.profileId ?? "profile-1",
			mediaFileId: `f-${play.metadataId}`,
			watchedAt: new Date(play.watchedAt),
			durationWatched: 600,
			isFullWatch: play.isFullWatch ?? true,
		})),
	);
}

function qFilterQuery(term: string) {
	const filters: WatchedHistoryRepositoryFilters = { q: term };

	return db
		.client()
		.select({ id: schema.watchedHistory.id })
		.from(schema.watchedHistory)
		.where(and(eq(schema.watchedHistory.profileId, "profile-1"), buildWhereConditions(filters, watchedHistoryQueryMap.filters)))
		.toSQL();
}

describe("watched-history q search", () => {
	test("matches movie and series title prefixes and an original title through FTS", async () => {
		await seedSearchTitles();
		await seedPlays([
			{ id: "h-voyage", metadataId: "m-star-voyage", watchedAt: "2026-11-04T20:00:00.000Z" },
			{ id: "h-series", metadataId: "m-star-series", watchedAt: "2026-11-03T20:00:00.000Z" },
			{ id: "h-starfall", metadataId: "m-starfall", watchedAt: "2026-11-02T20:00:00.000Z" },
			{ id: "h-harbor", metadataId: "m-harbor", watchedAt: "2026-11-01T20:00:00.000Z" },
		]);

		const prefix = await findWatchedPage("profile-1", { q: "Star", limit: 10 });

		expect(prefix.data.map((row) => row.id)).toEqual(["h-voyage", "h-series", "h-starfall"]);
		expect(prefix.total).toBe(3);

		const original = await findWatchedPage("profile-1", { q: "Viaje", limit: 10 });

		expect(original.data.map((row) => row.id)).toEqual(["h-voyage"]);
		expect(original.total).toBe(1);
	});

	test("matches an exact metadata id when no title token does", async () => {
		await seedSearchTitles();
		await seedPlays([{ id: "h-harbor", metadataId: "m-harbor", watchedAt: "2026-11-01T20:00:00.000Z" }]);

		const page = await findWatchedPage("profile-1", { q: "m-harbor", limit: 10 });

		expect(page.data.map((row) => row.id)).toEqual(["h-harbor"]);
		expect(page.total).toBe(1);
	});

	test("stays inside the profile's plays and keeps the other filters applied", async () => {
		await seedSearchTitles();
		await insertUsers(db.client(), { id: "user-2", name: "Grace", email: "grace@example.test", emailVerified: true });
		await insertProfiles(db.client(), { id: "profile-2", userId: "user-2", name: "Other" });
		await seedPlays([
			{ id: "h-voyage", metadataId: "m-star-voyage", watchedAt: "2026-11-04T20:00:00.000Z", isFullWatch: false },
			{ id: "h-starfall", metadataId: "m-starfall", watchedAt: "2026-11-02T20:00:00.000Z" },
			{ id: "h-other-profile", metadataId: "m-starfall", watchedAt: "2026-11-03T20:00:00.000Z", profileId: "profile-2" },
		]);

		const own = await findWatchedPage("profile-1", { q: "Star", limit: 10 });

		expect(own.data.map((row) => row.id)).toEqual(["h-voyage", "h-starfall"]);
		expect(own.total).toBe(2);

		const other = await findWatchedPage("profile-2", { q: "Star", limit: 10 });

		expect(other.data.map((row) => row.id)).toEqual(["h-other-profile"]);
		expect(other.total).toBe(1);

		const unfinished = await findWatchedPage("profile-1", { q: "Star", completed: false, limit: 10 });

		expect(unfinished.data.map((row) => row.id)).toEqual(["h-voyage"]);
		expect(unfinished.total).toBe(1);
	});

	test("a whitespace-only q returns no rows instead of the whole history", async () => {
		await seedSearchTitles();
		await seedPlays([{ id: "h-voyage", metadataId: "m-star-voyage", watchedAt: "2026-11-04T20:00:00.000Z" }]);

		const page = await findWatchedPage("profile-1", { q: "   ", limit: 10 });

		expect(page.data).toEqual([]);
		expect(page.total).toBe(0);
	});
});

const GATED_CORE_KEYS = [
	"createdAt",
	"durationWatched",
	"id",
	"isFullWatch",
	"isManual",
	"mediaFileId",
	"profileId",
	"updatedAt",
	"watchedAt",
];

/** A series play (newest) and a movie play, each title carrying one backdrop. */
async function seedGatedPlays(): Promise<void> {
	await seedSearchTitles();
	await db
		.client()
		.insert(schema.images)
		.values([
			{ id: "img-voyage", stableKey: "img-voyage", localPath: "/img/voyage.jpg", contentType: "image/jpeg" },
			{ id: "img-series", stableKey: "img-series", localPath: "/img/series.jpg", contentType: "image/jpeg" },
		]);
	await db
		.client()
		.insert(schema.metadataImages)
		.values([
			{ metadataId: "m-star-voyage", imageId: "img-voyage", imageType: "backdrop" },
			{ metadataId: "m-star-series", imageId: "img-series", imageType: "backdrop" },
		]);
	await seedPlays([
		{ id: "h-voyage", metadataId: "m-star-voyage", watchedAt: "2026-11-04T20:00:00.000Z" },
		{ id: "h-series", metadataId: "m-star-series", watchedAt: "2026-11-05T20:00:00.000Z" },
	]);
}

describe("watched-history include gating", () => {
	test("an empty include set answers the history core alone", async () => {
		await seedGatedPlays();

		const page = await findWatchedPage("profile-1", { limit: 10 }, new Set());

		expect(page.data.map((row) => row.id)).toEqual(["h-series", "h-voyage"]);
		expect(page.data.map((row) => Object.keys(row).toSorted())).toEqual([GATED_CORE_KEYS, GATED_CORE_KEYS]);
	});

	test("include=metadata loads the title and no other relation", async () => {
		await seedGatedPlays();

		const page = await findWatchedPage("profile-1", { limit: 10 }, new Set(["metadata"]));

		expect(page.data.map((row) => row.metadata?.id)).toEqual(["m-star-series", "m-star-voyage"]);
		expect(page.data.map((row) => Object.keys(row).toSorted())).toEqual([
			[...GATED_CORE_KEYS, "metadata"].toSorted(),
			[...GATED_CORE_KEYS, "metadata"].toSorted(),
		]);
	});

	test("include=episode loads the episode without its season or title", async () => {
		await seedGatedPlays();

		const page = await findWatchedPage("profile-1", { limit: 10 }, new Set(["episode"]));

		expect(page.data[0]?.episode).toMatchObject({ title: "Pilot" });
		expect(page.data[1]?.episode).toBeNull();
		expect(page.data.map((row) => Object.keys(row).toSorted())).toEqual([
			[...GATED_CORE_KEYS, "episode"].toSorted(),
			[...GATED_CORE_KEYS, "episode"].toSorted(),
		]);
	});

	test("include=season loads the season without the episode", async () => {
		await seedGatedPlays();

		const page = await findWatchedPage("profile-1", { limit: 10 }, new Set(["season"]));

		expect(page.data[0]?.season).toMatchObject({ seasonNumber: 1 });
		expect(page.data[1]?.season).toBeNull();
		expect(page.data.map((row) => Object.keys(row).toSorted())).toEqual([
			[...GATED_CORE_KEYS, "season"].toSorted(),
			[...GATED_CORE_KEYS, "season"].toSorted(),
		]);
	});

	test("include=backdrop loads the backdrop without the title", async () => {
		await seedGatedPlays();

		const page = await findWatchedPage("profile-1", { limit: 10 }, new Set(["backdrop"]));

		expect(page.data.map((row) => row.backdrop?.id)).toEqual(["img-series", "img-voyage"]);
		expect(page.data.map((row) => Object.keys(row).toSorted())).toEqual([
			[...GATED_CORE_KEYS, "backdrop"].toSorted(),
			[...GATED_CORE_KEYS, "backdrop"].toSorted(),
		]);
	});
});

describe("watched-history include default and lookahead", () => {
	test("no include argument keeps every relation on the row", async () => {
		await seedGatedPlays();

		const page = await findWatchedPage("profile-1", { limit: 10 });

		expect({
			metadataId: page.data[0]?.metadata.id,
			episodeTitle: page.data[0]?.episode?.title,
			seasonNumber: page.data[0]?.season?.seasonNumber,
			backdropId: page.data[0]?.backdrop?.id,
			keys: Object.keys(page.data[0] ?? {}).toSorted(),
		}).toEqual({
			metadataId: "m-star-series",
			episodeTitle: "Pilot",
			seasonNumber: 1,
			backdropId: "img-series",
			keys: [...GATED_CORE_KEYS, "backdrop", "episode", "metadata", "season"].toSorted(),
		});
	});

	test("the lookahead row is sliced away before its backdrop loads and the cursor still reaches it", async () => {
		await seedSearchTitles();
		await db
			.client()
			.insert(schema.images)
			.values({ id: "img-voyage", stableKey: "img-voyage", localPath: "/img/voyage.jpg", contentType: "image/jpeg" });
		await db.client().insert(schema.metadataImages).values({ metadataId: "m-star-voyage", imageId: "img-voyage", imageType: "backdrop" });
		await seedPlays([
			{ id: "h-voyage", metadataId: "m-star-voyage", watchedAt: "2026-11-04T20:00:00.000Z" },
			{ id: "h-starfall", metadataId: "m-starfall", watchedAt: "2026-11-03T20:00:00.000Z" },
			{ id: "h-harbor", metadataId: "m-harbor", watchedAt: "2026-11-02T20:00:00.000Z" },
		]);

		const first = await findWatchedPage("profile-1", { limit: 2 }, new Set(["backdrop"]));
		const second = await findWatchedPage("profile-1", { limit: 2, cursor: first.nextCursor }, new Set(["backdrop"]));

		expect(first.data.map((row) => [row.id, row.backdrop?.id ?? null])).toEqual([
			["h-voyage", "img-voyage"],
			["h-starfall", null],
		]);
		expect(second.data.map((row) => [row.id, row.backdrop?.id ?? null])).toEqual([["h-harbor", null]]);
		expect(second.nextCursor).toBeUndefined();
	});
});

describe("watched-history q plan", () => {
	test("q emits an FTS5 candidate query and no LIKE scan", () => {
		const query = qFilterQuery("Star");

		expect(query.sql).toContain("metadata_fts MATCH");
		expect(query.sql).not.toContain("LIKE");

		const plan = explainQueryPlan(db.sqlite(), query.sql, query.params);

		expect(plan).toContain("metadata_fts");
	});
});
