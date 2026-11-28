import { beforeEach, describe, expect, test } from "bun:test";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { insertProfiles, insertUsers } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { playbackEventsService } from "./playback-events.service";

const db = useTestDatabase();
let fileId = "";

beforeEach(async () => {
	await insertUsers(db.client(), { id: "user-1", name: "Alice", email: "alice@example.test", emailVerified: true });
	await insertProfiles(db.client(), { id: "profile-1", userId: "user-1", name: "Main" });
	fileId = await insertMovieMediaFile(db.client(), "/media/movie.mkv", "meta-1");
});

async function seedEvent(id: string, createdAt: Date): Promise<void> {
	await db
		.client()
		.insert(schema.playbackEvents)
		.values({
			id,
			profileId: "profile-1",
			mediaFileId: fileId,
			metadataId: "meta-1",
			sessionId: `session-${id}`,
			eventKind: "complete",
			position: 1000,
			duration: 1000,
			createdAt,
		});
}

async function storedEventIds(): Promise<string[]> {
	const rows = await db.client().select({ id: schema.playbackEvents.id }).from(schema.playbackEvents);

	return rows.map((row) => row.id).toSorted();
}

describe("playback events retention", () => {
	test("a retention of zero keeps every event", async () => {
		await seedEvent("old", new Date("2020-01-01T00:00:00.000Z"));
		await seedEvent("recent", new Date());

		const deleted = await playbackEventsService.applyRetention(0);

		expect(deleted).toBe(0);
		expect(await storedEventIds()).toEqual(["old", "recent"]);
	});

	test("a positive retention deletes only events older than the cutoff", async () => {
		await seedEvent("old", new Date("2020-01-01T00:00:00.000Z"));
		await seedEvent("recent", new Date());

		const deleted = await playbackEventsService.applyRetention(1);

		expect(deleted).toBe(1);
		expect(await storedEventIds()).toEqual(["recent"]);
	});
});
