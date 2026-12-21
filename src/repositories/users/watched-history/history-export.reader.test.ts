import { beforeEach, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { insertProfiles, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { type HistoryExportRow, streamHistoryExportRows } from "./history-export.reader";

const db = useTestDatabase();

beforeEach(async () => {
	await insertUsers(db.client(), [
		{ id: "user-1", name: "Ada", email: "ada@example.test", emailVerified: true },
		{ id: "user-2", name: "Bob", email: "bob@example.test", emailVerified: true },
	]);
	await insertProfiles(db.client(), [
		{ id: "profile-1", userId: "user-1", name: "Main" },
		{ id: "profile-2", userId: "user-2", name: "Other" },
	]);
});

async function collect(profileId: string, from?: Date, to?: Date): Promise<HistoryExportRow[]> {
	const rows: HistoryExportRow[] = [];
	for await (const row of streamHistoryExportRows({ profileId, from, to })) rows.push(row);

	return rows;
}

async function seedMovie(id: string): Promise<{ fileId: string; metadataId: string }> {
	const fileId = await insertMovieMediaFile(db.client(), `/media/${id}.mkv`, id);
	return { fileId, metadataId: id };
}

async function seedHistory(input: {
	id: string;
	profileId: string;
	fileId: string;
	watchedAt: string;
	completed?: boolean;
}): Promise<void> {
	await db
		.client()
		.insert(schema.watchedHistory)
		.values({
			id: input.id,
			profileId: input.profileId,
			mediaFileId: input.fileId,
			watchedAt: new Date(input.watchedAt),
			durationWatched: 600,
			isFullWatch: input.completed ?? false,
		});
}

async function seedEvent(input: {
	id: string;
	profileId: string;
	fileId: string;
	metadataId: string;
	kind: "stop" | "complete";
	createdAt: string;
}): Promise<void> {
	await db
		.client()
		.insert(schema.playbackEvents)
		.values({
			id: input.id,
			profileId: input.profileId,
			mediaFileId: input.fileId,
			metadataId: input.metadataId,
			sessionId: input.id,
			eventKind: input.kind,
			position: 300,
			duration: 1200,
			createdAt: new Date(input.createdAt),
		});
}

test("exports only the requested profile's watch records", async () => {
	const mine = await seedMovie("movie-mine");
	const theirs = await seedMovie("movie-theirs");
	await seedHistory({ id: "h-mine", profileId: "profile-1", fileId: mine.fileId, watchedAt: "2026-01-02T00:00:00.000Z" });
	await seedHistory({ id: "h-theirs", profileId: "profile-2", fileId: theirs.fileId, watchedAt: "2026-01-03T00:00:00.000Z" });
	await seedEvent({
		id: "e-theirs",
		profileId: "profile-2",
		fileId: theirs.fileId,
		metadataId: theirs.metadataId,
		kind: "stop",
		createdAt: "2026-01-04T00:00:00.000Z",
	});

	const rows = await collect("profile-1");

	expect(rows.map((row) => [row.title, row.source])).toEqual([["movie-mine", "history"]]);
});

test("includes both date bounds and excludes records outside them", async () => {
	const dates = ["2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z", "2026-01-03T00:00:00.000Z", "2026-01-04T00:00:00.000Z"];
	for (const [index, date] of dates.entries()) {
		const movie = await seedMovie(`movie-${index}`);
		await seedHistory({ id: `h-${index}`, profileId: "profile-1", fileId: movie.fileId, watchedAt: date });
	}

	const rows = await collect("profile-1", new Date("2026-01-02T00:00:00.000Z"), new Date("2026-01-03T00:00:00.000Z"));

	expect(rows.map((row) => row.watchedAt)).toEqual(["2026-01-03T00:00:00.000Z", "2026-01-02T00:00:00.000Z"]);
});

test("keeps the history row of a completion and skips its event twin", async () => {
	const completed = await seedMovie("movie-completed");
	const eventOnly = await seedMovie("movie-event-only");
	const stopped = await seedMovie("movie-stopped");
	const at = "2026-01-02T00:00:00.000Z";
	await seedHistory({ id: "h-completed", profileId: "profile-1", fileId: completed.fileId, watchedAt: at, completed: true });
	await seedEvent({
		id: "e-completed",
		profileId: "profile-1",
		fileId: completed.fileId,
		metadataId: completed.metadataId,
		kind: "complete",
		createdAt: at,
	});
	await seedEvent({
		id: "e-event-only",
		profileId: "profile-1",
		fileId: eventOnly.fileId,
		metadataId: eventOnly.metadataId,
		kind: "complete",
		createdAt: "2026-01-03T00:00:00.000Z",
	});
	await seedEvent({
		id: "e-stopped",
		profileId: "profile-1",
		fileId: stopped.fileId,
		metadataId: stopped.metadataId,
		kind: "stop",
		createdAt: "2026-01-04T00:00:00.000Z",
	});

	const rows = await collect("profile-1");

	expect(rows.map((row) => [row.title, row.source, row.completed])).toEqual([
		["movie-stopped", "event", false],
		["movie-event-only", "event", true],
		["movie-completed", "history", true],
	]);
});

test("exports an empty stream when the profile has no watch records", async () => {
	expect(await collect("profile-1")).toEqual([]);
});
