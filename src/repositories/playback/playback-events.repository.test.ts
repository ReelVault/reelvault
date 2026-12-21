import { beforeEach, describe, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { decodeCursor } from "@/integrations/drizzle-orm/query/keyset/keyset-cursor.utils";

import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { insertProfiles, insertUsers } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { insertTerminalIfAbsent, listByProfile, listByTitle, type NewPlaybackEvent, pruneOlderThan } from "./playback-events.repository";

const db = useTestDatabase();
let fileId = "";
let otherFileId = "";

beforeEach(async () => {
	await insertUsers(db.client(), { id: "user-1", name: "Alice", email: "alice@example.test", emailVerified: true });
	await insertProfiles(db.client(), { id: "profile-1", userId: "user-1", name: "Main" });
	await insertUsers(db.client(), { id: "user-2", name: "Bob", email: "bob@example.test", emailVerified: true });
	await insertProfiles(db.client(), { id: "profile-2", userId: "user-2", name: "Other" });
	fileId = await insertMovieMediaFile(db.client(), "/media/movie.mkv", "meta-1");
	otherFileId = await insertMovieMediaFile(db.client(), "/media/other.mkv", "meta-2");
});

async function seedEvent(values: Partial<NewPlaybackEvent>): Promise<void> {
	await db
		.client()
		.insert(schema.playbackEvents)
		.values({
			profileId: "profile-1",
			mediaFileId: fileId,
			metadataId: "meta-1",
			sessionId: "session-1",
			eventKind: "stop",
			position: 600,
			duration: 1000,
			...values,
		});
}

describe("playback events repository", () => {
	test("lists a profile's events newest first and continues with a cursor", async () => {
		await seedEvent({ id: "event-1", createdAt: new Date("2026-01-01T00:00:00.000Z"), sessionId: "session-1" });
		await seedEvent({ id: "event-2", createdAt: new Date("2026-01-02T00:00:00.000Z"), sessionId: "session-2" });
		await seedEvent({ id: "event-3", createdAt: new Date("2026-01-03T00:00:00.000Z"), sessionId: "session-3" });
		await seedEvent({
			profileId: "profile-2",
			id: "event-4",
			sessionId: "session-4",
			createdAt: new Date("2026-01-04T00:00:00.000Z"),
		});

		const firstPage = await listByProfile("profile-1", { limit: 2 });
		expect(firstPage.data.map((event) => event.sessionId)).toEqual(["session-3", "session-2"]);
		expect(firstPage.nextCursor ? decodeCursor(firstPage.nextCursor) : null).toEqual({
			createdAt: Date.parse("2026-01-02T00:00:00.000Z"),
			id: "event-2",
		});

		const secondPage = await listByProfile("profile-1", { limit: 2, cursor: firstPage.nextCursor ?? undefined });
		expect(secondPage.data.map((event) => event.sessionId)).toEqual(["session-1"]);
		expect(secondPage.nextCursor).toBeNull();
	});

	test("lists only the events of one title", async () => {
		await seedEvent({ id: "event-1", sessionId: "session-1" });
		await seedEvent({
			id: "event-2",
			sessionId: "session-2",
			mediaFileId: otherFileId,
			metadataId: "meta-2",
		});

		const page = await listByTitle("meta-2");

		expect(page.data).toEqual([expect.objectContaining({ sessionId: "session-2", mediaFileId: otherFileId, metadataId: "meta-2" })]);
	});

	test("a second terminal event for the same session inserts nothing", async () => {
		const inserted = await insertTerminalIfAbsent({
			profileId: "profile-1",
			mediaFileId: fileId,
			metadataId: "meta-1",
			sessionId: "session-1",
			eventKind: "stop",
			position: 600,
			duration: 1000,
			isAutomated: false,
		});
		const duplicate = await insertTerminalIfAbsent({
			profileId: "profile-1",
			mediaFileId: fileId,
			metadataId: "meta-1",
			sessionId: "session-1",
			eventKind: "complete",
			position: 1000,
			duration: 1000,
			isAutomated: false,
		});
		const otherSession = await insertTerminalIfAbsent({
			profileId: "profile-1",
			mediaFileId: fileId,
			metadataId: "meta-1",
			sessionId: "session-2",
			eventKind: "complete",
			position: 1000,
			duration: 1000,
			isAutomated: true,
		});

		expect(inserted).toBe(true);
		expect(duplicate).toBe(false);
		expect(otherSession).toBe(true);
		const rows = await db.client().select().from(schema.playbackEvents).orderBy(schema.playbackEvents.sessionId);
		expect(rows).toEqual([
			expect.objectContaining({ sessionId: "session-1", eventKind: "stop", position: 600, duration: 1000, isAutomated: false }),
			expect.objectContaining({ sessionId: "session-2", eventKind: "complete", position: 1000, duration: 1000, isAutomated: true }),
		]);
	});

	test("prunes only rows older than the cutoff in bounded batches", async () => {
		for (const day of [1, 2, 3, 4, 5]) {
			await seedEvent({
				id: `old-${day}`,
				createdAt: new Date(`2026-01-0${day}T00:00:00.000Z`),
				sessionId: `old-${day}`,
			});
		}
		await seedEvent({ id: "new-1", createdAt: new Date("2026-01-10T00:00:00.000Z"), sessionId: "new-1" });
		await seedEvent({ id: "new-2", createdAt: new Date("2026-01-11T00:00:00.000Z"), sessionId: "new-2" });

		const deleted = await pruneOlderThan(new Date("2026-01-06T00:00:00.000Z"), 2);

		expect(deleted).toBe(5);
		const remaining = await db.client().select({ sessionId: schema.playbackEvents.sessionId }).from(schema.playbackEvents);
		expect(remaining.map((row) => row.sessionId).toSorted()).toEqual(["new-1", "new-2"]);
	});
});
