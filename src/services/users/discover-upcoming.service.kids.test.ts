// awaits: sequential-file — the calendar query reads the ratings and dates written during setup
import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { insertMovieMediaFile, insertSeriesEpisode } from "../../../tests/helpers/media.fixture";
import { insertProfiles, insertUsers } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { getUpcomingPage } from "./discover-upcoming.service";

const { client } = useTestDatabase();
let episodeId = "";

beforeEach(async () => {
	const db = client();
	await insertUsers(db, [
		{ id: "user-1", name: "Kid", email: "kid@example.com", emailVerified: true },
		{ id: "user-2", name: "Adult", email: "adult@example.com", emailVerified: true },
	]);
	await insertProfiles(db, [
		{ id: "profile-kids", userId: "user-1", name: "Kids", kids: true },
		{ id: "profile-adult", userId: "user-2", name: "Adult", kids: false },
		{ id: "profile-capped", userId: "user-2", name: "Capped", kids: false, ratingCeiling: "PG" },
	]);
	await insertMovieMediaFile(db, "/movies/g.mkv", "movie-g");
	await db.update(schema.metadata).set({ contentRating: "G", releaseDate: "2026-12-15" }).where(eq(schema.metadata.id, "movie-g"));

	const series = await insertSeriesEpisode(db, null);
	episodeId = series.episodeId;
	await db.update(schema.metadata).set({ contentRating: "R" }).where(eq(schema.metadata.id, series.metadataId));
	await db.update(schema.episodes).set({ airDate: "2026-12-16" }).where(eq(schema.episodes.id, series.episodeId));
});

afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
});

test("a kids calendar excludes movies and episodes above the server rating ceiling", async () => {
	systemSettingsStore.setRuntimeValue("profiles.kids.maxContentRating", "PG");
	const query = { from: "2026-12-01", to: "2026-12-31", limit: 20 };

	const kids = await getUpcomingPage(query, undefined, "profile-kids");
	const adults = await getUpcomingPage(query, undefined, "profile-adult");

	expect(kids.data.map((card) => card.id)).toEqual(["movie-g"]);
	expect(adults.data.map((card) => card.id).toSorted()).toEqual(["movie-g", episodeId].toSorted());
});

test("the calendar total and page flags count only titles the profile may see", async () => {
	systemSettingsStore.setRuntimeValue("profiles.kids.maxContentRating", "PG");
	const query = { from: "2026-12-01", to: "2026-12-31", limit: 20 };

	const kids = await getUpcomingPage(query, undefined, "profile-kids");
	const adults = await getUpcomingPage(query, undefined, "profile-adult");

	expect(kids.total).toBe(1);
	expect(kids.totalPages).toBe(1);
	expect(kids.hasMore).toBe(false);
	expect(adults.total).toBe(2);
});

test("an explicit ceiling on a non-kids profile hides the same titles as the kids preset", async () => {
	const query = { from: "2026-12-01", to: "2026-12-31", limit: 20 };

	const capped = await getUpcomingPage(query, undefined, "profile-capped");
	const adult = await getUpcomingPage(query, undefined, "profile-adult");

	expect(capped.data.map((card) => card.id)).toEqual(["movie-g"]);
	expect(capped.total).toBe(1);
	expect(adult.data.map((card) => card.id).toSorted()).toEqual(["movie-g", episodeId].toSorted());
});
