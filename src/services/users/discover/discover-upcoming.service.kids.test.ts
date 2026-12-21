// awaits: sequential-file — the calendar query reads the ratings and dates written during setup
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { clearPolicyState, insertPolicyProfiles } from "../../../../tests/helpers/kids-policy.fixture";
import { insertMovieMediaFile, insertSeriesEpisode } from "../../../../tests/helpers/media.fixture";
import { insertEpisodes, insertLibraries, insertMediaFiles, insertMetadata, insertSeasons } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { getUpcomingPage } from "./discover-upcoming.service";

const { client, db: database } = useTestDatabase();
let episodeId = "";

beforeEach(async () => {
	const db = client();
	await insertPolicyProfiles(db);
	await insertMovieMediaFile(db, "/movies/g.mkv", "movie-g");
	await db.update(schema.metadata).set({ contentRating: "G", releaseDate: "2026-12-15" }).where(eq(schema.metadata.id, "movie-g"));

	const series = await insertSeriesEpisode(db, null);
	episodeId = series.episodeId;
	await db.update(schema.metadata).set({ contentRating: "R" }).where(eq(schema.metadata.id, series.metadataId));
	await db.update(schema.episodes).set({ airDate: "2026-12-16" }).where(eq(schema.episodes.id, series.episodeId));
});

afterEach(clearPolicyState);

async function insertRatedMovie(id: string, rating: string, releaseDate: string): Promise<void> {
	await insertMovieMediaFile(client(), `/movies/${id}.mkv`, id);
	await client().update(schema.metadata).set({ contentRating: rating, releaseDate }).where(eq(schema.metadata.id, id));
}

/** A second series, so the calendar has an allowed and an excluded episode. */
async function insertAllowedEpisode(): Promise<void> {
	const db = client();
	const [library] = await insertLibraries(db, { id: "library-allowed-series", name: "Allowed Series", type: "tv_shows" });
	if (!library) throw new Error("Expected the library insert to return a row");
	await insertMetadata(db, {
		id: "show-allowed",
		stableKey: "show-allowed",
		title: "Allowed Show",
		type: "tv_show",
		releaseDate: "2020-01-01",
		contentRating: "G",
	});
	await insertSeasons(db, { id: "season-allowed", stableKey: "season-allowed", metadataId: "show-allowed", seasonNumber: 1 });
	await insertEpisodes(db, {
		id: "episode-allowed",
		stableKey: "episode-allowed",
		seasonId: "season-allowed",
		episodeNumber: 1,
		title: "Allowed Pilot",
		airDate: "2026-12-06",
	});
	await insertMediaFiles(db, {
		libraryId: library.id,
		metadataId: "show-allowed",
		episodeId: "episode-allowed",
		filePath: "/tv/allowed/s01e01.mkv",
		fileName: "s01e01.mkv",
	});
}

test("a kids calendar excludes movies and episodes outside the policy rating list", async () => {
	const query = { from: "2026-12-01", to: "2026-12-31", limit: 20 };

	const kids = await getUpcomingPage(query, undefined, "profile-kids");
	const adults = await getUpcomingPage(query, undefined, "profile-adult");

	expect(kids.data.map((card) => card.id)).toEqual(["movie-g"]);
	expect(adults.data.map((card) => card.id).toSorted()).toEqual(["movie-g", episodeId].toSorted());
});

test("the calendar total and page flags count only titles the profile may see", async () => {
	const query = { from: "2026-12-01", to: "2026-12-31", limit: 20 };

	const kids = await getUpcomingPage(query, undefined, "profile-kids");
	const adults = await getUpcomingPage(query, undefined, "profile-adult");

	expect(kids.total).toBe(1);
	expect(kids.totalPages).toBe(1);
	expect(kids.hasMore).toBe(false);
	expect(adults.total).toBe(2);
});

test("a second policy with the same rating list hides the same titles", async () => {
	const query = { from: "2026-12-01", to: "2026-12-31", limit: 20 };

	const capped = await getUpcomingPage(query, undefined, "profile-capped");
	const adult = await getUpcomingPage(query, undefined, "profile-adult");

	expect(capped.data.map((card) => card.id)).toEqual(["movie-g"]);
	expect(capped.total).toBe(1);
	expect(adult.data.map((card) => card.id).toSorted()).toEqual(["movie-g", episodeId].toSorted());
});

test("a restricted calendar filters both branches before slicing the page", async () => {
	await insertAllowedEpisode();
	await client().update(schema.episodes).set({ airDate: "2026-12-05" }).where(eq(schema.episodes.id, episodeId));
	await insertRatedMovie("upcoming-r-1", "R", "2026-12-01");
	await insertRatedMovie("upcoming-r-2", "R", "2026-12-02");
	await insertRatedMovie("upcoming-g-1", "G", "2026-12-03");
	await insertRatedMovie("upcoming-g-2", "G", "2026-12-04");

	const querySpy = spyOn(database(), "all");
	let page: Awaited<ReturnType<typeof getUpcomingPage>>;
	let calendarStatements = 0;
	try {
		page = await getUpcomingPage({ from: "2026-12-01", to: "2026-12-31", limit: 2, page: 1 }, undefined, "profile-kids");
		// The old restricted path ran a count probe and then a read-all, so two
		// paged reads; the filtered calendar page is one.
		calendarStatements = querySpy.mock.calls.length;
	} finally {
		querySpy.mockRestore();
	}

	expect(page.data.map((card) => card.id)).toEqual(["upcoming-g-1", "upcoming-g-2"]);
	expect(page.total).toBe(4);
	expect(page.totalPages).toBe(2);
	expect(page.hasMore).toBeTrue();
	expect(calendarStatements).toBe(1);
});
