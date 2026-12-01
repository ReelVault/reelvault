// awaits: sequential-file — ranking reads the playback rows written during setup
import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { insertProfiles, insertUsers } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { discoverTop10Service } from "./discover-top10.service";

const NOW = Date.parse("2026-01-15T12:00:00.000Z");
const { client } = useTestDatabase();

beforeEach(async () => {
	const db = client();
	await insertUsers(db, [
		{ id: "user-1", name: "Kid", email: "kid@example.com", emailVerified: true },
		{ id: "user-2", name: "Adult", email: "adult@example.com", emailVerified: true },
	]);
	await insertProfiles(db, [
		{ id: "profile-kids", userId: "user-1", name: "Kids", kids: true },
		{ id: "profile-adult", userId: "user-2", name: "Adult", kids: false },
	]);
	const gFile = await insertMovieMediaFile(db, "/movies/g.mkv", "movie-g");
	const rFile = await insertMovieMediaFile(db, "/movies/r.mkv", "movie-r");
	await db.update(schema.metadata).set({ contentRating: "G" }).where(eq(schema.metadata.id, "movie-g"));
	await db.update(schema.metadata).set({ contentRating: "R" }).where(eq(schema.metadata.id, "movie-r"));
	await db.insert(schema.playbackEvents).values([
		{
			id: "event-g",
			profileId: "profile-adult",
			mediaFileId: gFile,
			metadataId: "movie-g",
			sessionId: "session-g",
			eventKind: "complete",
			createdAt: new Date("2026-01-14T12:00:00.000Z"),
		},
		{
			id: "event-r",
			profileId: "profile-adult",
			mediaFileId: rFile,
			metadataId: "movie-r",
			sessionId: "session-r",
			eventKind: "complete",
			createdAt: new Date("2026-01-14T12:00:00.000Z"),
		},
	]);
});

afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
});

test("a kids profile sees only top-10 titles at or below the server rating ceiling", async () => {
	systemSettingsStore.setRuntimeValue("profiles.kids.maxContentRating", "PG");

	const kids = await discoverTop10Service.getTop10({ window: "week", limit: 10 }, NOW, "profile-kids");
	const adult = await discoverTop10Service.getTop10({ window: "week", limit: 10 }, NOW, "profile-adult");

	expect(kids.items.map((item) => [item.rank, item.metadata.id])).toEqual([[1, "movie-g"]]);
	expect(adult.items.map((item) => item.metadata.id).toSorted()).toEqual(["movie-g", "movie-r"]);
});
