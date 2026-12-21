// awaits: sequential-file — ranking reads the playback rows written during setup
import { afterEach, beforeEach, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { clearPolicyState, seedRatedTitles } from "../../../../tests/helpers/kids-policy.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { discoverTop10Service } from "./discover-top10.service";

const NOW = Date.parse("2026-01-15T12:00:00.000Z");
const { client } = useTestDatabase();

beforeEach(async () => {
	const db = client();
	const { gFile, rFile } = await seedRatedTitles(db);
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
	clearPolicyState();
});

test("a kids profile sees only top-10 titles at or below the server rating ceiling", async () => {
	const kids = await discoverTop10Service.getTop10({ window: "week", limit: 10 }, NOW, "profile-kids");
	const adult = await discoverTop10Service.getTop10({ window: "week", limit: 10 }, NOW, "profile-adult");

	expect(kids.items.map((item) => [item.rank, item.metadata.id])).toEqual([[1, "movie-g"]]);
	expect(adult.items.map((item) => item.metadata.id).toSorted()).toEqual(["movie-g", "movie-r"]);
});

test("filters a narrow projection by a content rating the projection does not return", async () => {
	const kids = await discoverTop10Service.getTop10({ window: "week", limit: 10, fields: "id,title" }, NOW, "profile-kids");

	expect(kids.items.map((item) => [item.rank, item.plays, item.metadata.id, item.metadata.title])).toEqual([[1, 1, "movie-g", "Matrix G"]]);
	expect(Object.keys(kids.items[0]?.metadata ?? {})).toEqual(["id", "title"]);
});

test("an explicit ceiling on a non-kids profile is honored by the top-10 ranking", async () => {
	const capped = await discoverTop10Service.getTop10({ window: "week", limit: 10 }, NOW, "profile-capped");

	expect(capped.items.map((item) => [item.rank, item.metadata.id])).toEqual([[1, "movie-g"]]);
});
