import { beforeEach, describe, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { insertProfiles, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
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

async function storedEvents() {
	return await db.client().select().from(schema.playbackEvents);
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

describe("playback events on session end", () => {
	test("a stop mid-title writes one stop event with its position and duration", async () => {
		await playbackEventsService.recordSessionEnd({
			sessionId: "session-1",
			profileId: "profile-1",
			mediaFileId: fileId,
			position: 600,
			duration: 1000,
			isAutomated: true,
		});

		expect(await storedEvents()).toEqual([
			expect.objectContaining({
				profileId: "profile-1",
				mediaFileId: fileId,
				metadataId: "meta-1",
				sessionId: "session-1",
				eventKind: "stop",
				position: 600,
				duration: 1000,
				isAutomated: true,
			}),
		]);
	});

	test("a completed session writes complete only", async () => {
		await playbackEventsService.recordSessionEnd({
			sessionId: "session-1",
			profileId: "profile-1",
			mediaFileId: fileId,
			position: 1000,
			duration: 1000,
		});

		expect(await storedEvents()).toEqual([
			expect.objectContaining({ sessionId: "session-1", eventKind: "complete", position: 1000, duration: 1000 }),
		]);
	});

	test("a repeated stop keeps a single terminal event", async () => {
		const stop = {
			sessionId: "session-1",
			profileId: "profile-1",
			mediaFileId: fileId,
			position: 600,
			duration: 1000,
		};

		await playbackEventsService.recordSessionEnd(stop);
		await playbackEventsService.recordSessionEnd(stop);

		expect(await storedEvents()).toEqual([expect.objectContaining({ sessionId: "session-1", eventKind: "stop" })]);
	});
});

describe("playback events terminal arbitration", () => {
	test("a completion reported after a stop keeps the stop event", async () => {
		await playbackEventsService.recordSessionEnd({
			sessionId: "session-1",
			profileId: "profile-1",
			mediaFileId: fileId,
			position: 600,
			duration: 1000,
		});
		await playbackEventsService.recordSessionEnd({
			sessionId: "session-1",
			profileId: "profile-1",
			mediaFileId: fileId,
			position: 1000,
			duration: 1000,
		});

		expect(await storedEvents()).toEqual([
			expect.objectContaining({ sessionId: "session-1", eventKind: "stop", position: 600, duration: 1000 }),
		]);
	});

	test("concurrent duplicate session ends keep a single terminal event", async () => {
		const stop = {
			sessionId: "session-1",
			profileId: "profile-1",
			mediaFileId: fileId,
			position: 600,
			duration: 1000,
		};

		await Promise.all([playbackEventsService.recordSessionEnd(stop), playbackEventsService.recordSessionEnd(stop)]);

		expect(await storedEvents()).toEqual([
			expect.objectContaining({ sessionId: "session-1", eventKind: "stop", position: 600, duration: 1000 }),
		]);
	});

	test("a second session writes its own terminal event", async () => {
		await playbackEventsService.recordSessionEnd({
			sessionId: "session-1",
			profileId: "profile-1",
			mediaFileId: fileId,
			position: 600,
			duration: 1000,
		});
		await playbackEventsService.recordSessionEnd({
			sessionId: "session-2",
			profileId: "profile-1",
			mediaFileId: fileId,
			position: 1000,
			duration: 1000,
		});

		const events = (await storedEvents()).toSorted((a, b) => a.sessionId.localeCompare(b.sessionId));
		expect(events).toEqual([
			expect.objectContaining({ sessionId: "session-1", eventKind: "stop", position: 600 }),
			expect.objectContaining({ sessionId: "session-2", eventKind: "complete", position: 1000 }),
		]);
	});

	test("a session end does not add a stop after the progress write completed the title", async () => {
		await db.client().insert(schema.playbackEvents).values({
			id: "complete-1",
			profileId: "profile-1",
			mediaFileId: fileId,
			metadataId: "meta-1",
			sessionId: "session-1",
			eventKind: "complete",
			position: 1000,
			duration: 1000,
		});

		await playbackEventsService.recordSessionEnd({
			sessionId: "session-1",
			profileId: "profile-1",
			mediaFileId: fileId,
			position: 600,
			duration: 1000,
		});

		expect(await storedEvents()).toEqual([expect.objectContaining({ id: "complete-1", eventKind: "complete" })]);
	});
});
