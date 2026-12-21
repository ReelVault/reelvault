import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DAY, MINUTE } from "@/config/server/server.constants";
import { DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { recordInterruptedSession } from "@/modules/streaming/runtime/interrupted-session.recorder";
import { interruptedPlaybackSessionRepository } from "@/repositories/playback/interrupted-playback-session.repository";
import { watchedHistoryRepository } from "@/repositories/users/watched-history/watched-history.repository";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { insertMovieMediaFile, seedTitle } from "../helpers/media.fixture";
import { useTimeZone } from "../helpers/time-zone.helper";

// Fixed, so the timestamps the rows store (second precision) can be written as literals.
const NOW = Date.parse("2026-01-15T12:00:00.123Z");
const HOUR = 60 * MINUTE;

const tempDirs: string[] = [];
const spies: Array<{ mockRestore(): void }> = [];
let factory: DatabaseFactory;

beforeEach(() => {
	const tempDir = mkdtempSync(join(tmpdir(), "rv-interrupted-"));
	tempDirs.push(tempDir);
	factory = new DatabaseFactory(join(tempDir, "test.sqlite"));
	factory.migrate();
	spies.push(spyOn(databaseFactory, "getClient").mockImplementation((options) => factory.getClient(options)));
});

afterEach(() => {
	for (const spy of spies.splice(0)) spy.mockRestore();
	for (const dir of tempDirs.splice(0)) removeTreeSync(dir);
});

function interruptedRow(id: string, playedSeconds: number, endedAtMs: number) {
	return {
		id,
		profileId: "profile-1",
		mediaFileId: "mf-1",
		startedAt: new Date(endedAtMs - playedSeconds * 1000),
		endedAt: new Date(endedAtMs),
		playedSeconds,
		furthestPositionSeconds: playedSeconds,
		durationSeconds: 3_600,
		reason: "client-stop",
	};
}

describe("interrupted playback sessions", () => {
	test("the recorder keeps only sessions that played and stopped short of the completion line", async () => {
		await seedTitle(factory.getClient());
		const session = { profileId: "profile-1", mediaFileId: "mf-1", reason: "client-stop", startedAt: NOW - HOUR, durationSeconds: 3_600 };

		await recordInterruptedSession({ ...session, playedSeconds: 120.4, furthestPositionSeconds: 130 }, new Date(NOW));
		// Never started playing: no media time, nothing to count.
		await recordInterruptedSession({ ...session, playedSeconds: 0, furthestPositionSeconds: 0 }, new Date(NOW));
		// Reached 91.7 % of the title: watched history holds this play, so it is not interrupted.
		await recordInterruptedSession({ ...session, playedSeconds: 3_000, furthestPositionSeconds: 3_300 }, new Date(NOW));

		const rows = await factory
			.getClient()
			.select({
				playedSeconds: schema.interruptedPlaybackSessions.playedSeconds,
				furthestPositionSeconds: schema.interruptedPlaybackSessions.furthestPositionSeconds,
				durationSeconds: schema.interruptedPlaybackSessions.durationSeconds,
				reason: schema.interruptedPlaybackSessions.reason,
			})
			.from(schema.interruptedPlaybackSessions);
		expect(rows).toEqual([{ playedSeconds: 120, furthestPositionSeconds: 130, durationSeconds: 3_600, reason: "client-stop" }]);
	});

	test("the recorder keeps a one-second play when the title has no known duration", async () => {
		await seedTitle(factory.getClient());
		const session = {
			profileId: "profile-1",
			mediaFileId: "mf-1",
			reason: "client-stop",
			startedAt: NOW - HOUR,
			durationSeconds: null,
		};

		await recordInterruptedSession({ ...session, playedSeconds: 1.4, furthestPositionSeconds: 2 }, new Date(NOW));

		const rows = await factory
			.getClient()
			.select({
				playedSeconds: schema.interruptedPlaybackSessions.playedSeconds,
				furthestPositionSeconds: schema.interruptedPlaybackSessions.furthestPositionSeconds,
				durationSeconds: schema.interruptedPlaybackSessions.durationSeconds,
				reason: schema.interruptedPlaybackSessions.reason,
			})
			.from(schema.interruptedPlaybackSessions);
		expect(rows).toEqual([{ playedSeconds: 1, furthestPositionSeconds: 2, durationSeconds: null, reason: "client-stop" }]);
	});

	test("the admin analytics count interrupted sessions above the minimum next to finished titles", async () => {
		await seedTitle(factory.getClient());
		const client = factory.getClient();
		await client.insert(schema.watchedHistory).values({
			id: "wh-1",
			profileId: "profile-1",
			mediaFileId: "mf-1",
			durationWatched: 3_000,
			isFullWatch: true,
			watchedAt: new Date(NOW - HOUR),
		});
		await client
			.insert(schema.interruptedPlaybackSessions)
			.values([
				interruptedRow("ip-short", 45, NOW - 2 * HOUR),
				interruptedRow("ip-long", 300, NOW - 3 * HOUR),
				interruptedRow("ip-old", 600, NOW - 30 * DAY),
			]);
		const since = new Date(NOW - 7 * DAY);

		const withMinimum = await watchedHistoryRepository.findGlobalAnalytics({ since, minInterruptedSeconds: 60 });
		expect(withMinimum).toMatchObject({ totalPlays: 2, completedPlays: 1, totalMinutes: 55, activeUsers: 1 });
		expect(withMinimum.recentPlays.map((play) => ({ id: play.id, isFullWatch: play.isFullWatch }))).toEqual([
			{ id: "wh-1", isFullWatch: true },
			{ id: "ip-long", isFullWatch: false },
		]);
		expect(withMinimum.recentPlays[0]?.watchedAt).toEqual(new Date("2026-01-15T11:00:00.000Z"));
		expect(withMinimum.leaderboard[0]?.lastWatchedAt).toEqual(new Date("2026-01-15T11:00:00.000Z"));

		const withoutMinimum = await watchedHistoryRepository.findGlobalAnalytics({ since, minInterruptedSeconds: 0 });
		expect(withoutMinimum).toMatchObject({ totalPlays: 3, completedPlays: 1 });

		const top = await watchedHistoryRepository.findTopPlayedMedia({ since, minInterruptedSeconds: 60, limit: 10 });
		expect(top).toEqual([
			expect.objectContaining({ id: "meta-1", title: "Heat", watchCount: 2, totalDurationWatched: 3_300, isCompleted: true }),
		]);
	});

	test("pruneOlderThan deletes interrupted sessions that ended before the cutoff", async () => {
		await seedTitle(factory.getClient());
		await factory
			.getClient()
			.insert(schema.interruptedPlaybackSessions)
			.values([interruptedRow("old", 120, NOW - 400 * DAY), interruptedRow("fresh", 120, NOW - 5 * DAY)]);

		const deleted = await interruptedPlaybackSessionRepository.pruneOlderThan(new Date(NOW - 365 * DAY));

		expect(deleted).toBe(1);
		const remaining = await factory
			.getClient()
			.select({ id: schema.interruptedPlaybackSessions.id })
			.from(schema.interruptedPlaybackSessions);
		expect(remaining.map((row) => row.id)).toEqual(["fresh"]);
	});
});

describe("most-played titles", () => {
	test("keeps the earlier title when totals tie at the limit", async () => {
		await seedTitle(factory.getClient());
		const client = factory.getClient();
		const fileA = await insertMovieMediaFile(client, "/media/title-a.mkv", "title-a");
		const fileB = await insertMovieMediaFile(client, "/media/title-b.mkv", "title-b");
		const fileC = await insertMovieMediaFile(client, "/media/title-c.mkv", "title-c");
		const fileD = await insertMovieMediaFile(client, "/media/title-d.mkv", "title-d");
		await client.insert(schema.watchedHistory).values([
			{
				id: "wh-a",
				profileId: "profile-1",
				mediaFileId: fileA,
				durationWatched: 300,
				isFullWatch: false,
				watchedAt: new Date(NOW - 4 * HOUR),
			},
			{
				id: "wh-b",
				profileId: "profile-1",
				mediaFileId: fileB,
				durationWatched: 200,
				isFullWatch: false,
				watchedAt: new Date(NOW - 3 * HOUR),
			},
			{
				id: "wh-c",
				profileId: "profile-1",
				mediaFileId: fileC,
				durationWatched: 200,
				isFullWatch: false,
				watchedAt: new Date(NOW - 2 * HOUR),
			},
			{ id: "wh-d", profileId: "profile-1", mediaFileId: fileD, durationWatched: 100, isFullWatch: false, watchedAt: new Date(NOW - HOUR) },
		]);

		const top = await watchedHistoryRepository.findTopPlayedMedia({ since: new Date(NOW - 7 * DAY), minInterruptedSeconds: 60, limit: 2 });

		expect(top.map((row) => row.id)).toEqual(["title-a", "title-b"]);
		expect(top.map((row) => row.totalDurationWatched)).toEqual([300, 200]);
	});
});

describe("global analytics distribution", () => {
	// Plays are built from local date fields, so the weekday, hour and day literals below hold in any runner time zone.
	function distributionPlay(id: string, watchedAt: Date, durationWatched: number) {
		return { id, profileId: "profile-1", mediaFileId: "mf-1", durationWatched, isFullWatch: false, watchedAt };
	}

	test("returns no distribution rows when the window has no plays", async () => {
		await seedTitle(factory.getClient());

		const result = await watchedHistoryRepository.findGlobalAnalytics({ since: new Date(2026, 0, 1), minInterruptedSeconds: 60 });

		expect(result.hourlyRows).toEqual([]);
		expect(result.dailyRows).toEqual([]);
	});

	test("orders hourly rows by weekday then hour and daily rows by day across weeks", async () => {
		await seedTitle(factory.getClient());
		await factory
			.getClient()
			.insert(schema.watchedHistory)
			.values([
				distributionPlay("wh-mon-12", new Date(2026, 0, 12, 9, 5), 3_600),
				distributionPlay("wh-sat-late", new Date(2026, 0, 10, 23, 10), 59),
				distributionPlay("wh-sun-4", new Date(2026, 0, 4, 9, 30), 1_800),
				distributionPlay("wh-wed-14", new Date(2026, 0, 14, 12), 30),
				distributionPlay("wh-mon-5-morning", new Date(2026, 0, 5, 9, 15), 3_600),
				distributionPlay("wh-sun-11", new Date(2026, 0, 11, 9, 55), 3_660),
				distributionPlay("wh-mon-5-night", new Date(2026, 0, 5, 3, 45), 900),
				distributionPlay("wh-wed-7", new Date(2026, 0, 7, 12), 0),
				distributionPlay("wh-sat-early", new Date(2026, 0, 10, 0, 5), 61),
			]);

		const result = await watchedHistoryRepository.findGlobalAnalytics({ since: new Date(2025, 11, 1), minInterruptedSeconds: 60 });

		expect(result.hourlyRows).toEqual([
			{ dayOfWeek: 0, hour: 9, minutes: 91 },
			{ dayOfWeek: 1, hour: 3, minutes: 15 },
			{ dayOfWeek: 1, hour: 9, minutes: 120 },
			{ dayOfWeek: 3, hour: 12, minutes: 1 },
			{ dayOfWeek: 6, hour: 0, minutes: 1 },
			{ dayOfWeek: 6, hour: 23, minutes: 1 },
		]);
		expect(result.dailyRows).toEqual([
			{ day: "2026-01-04", minutes: 30, playCount: 1 },
			{ day: "2026-01-05", minutes: 75, playCount: 2 },
			{ day: "2026-01-07", minutes: 0, playCount: 1 },
			{ day: "2026-01-10", minutes: 2, playCount: 2 },
			{ day: "2026-01-11", minutes: 61, playCount: 1 },
			{ day: "2026-01-12", minutes: 60, playCount: 1 },
			{ day: "2026-01-14", minutes: 1, playCount: 1 },
		]);
	});

	test("rounds a half minute up in the hourly and daily buckets", async () => {
		await seedTitle(factory.getClient());
		await factory
			.getClient()
			.insert(schema.watchedHistory)
			.values([
				distributionPlay("wh-tue-11", new Date(2026, 0, 6, 11), 60),
				distributionPlay("wh-mon-12", new Date(2026, 0, 12, 9), 45),
				distributionPlay("wh-tue-10", new Date(2026, 0, 6, 10), 30),
				distributionPlay("wh-mon-5", new Date(2026, 0, 5, 9), 45),
			]);

		const result = await watchedHistoryRepository.findGlobalAnalytics({ since: new Date(2025, 11, 1), minInterruptedSeconds: 60 });

		expect(result.hourlyRows).toEqual([
			{ dayOfWeek: 1, hour: 9, minutes: 2 },
			{ dayOfWeek: 2, hour: 10, minutes: 1 },
			{ dayOfWeek: 2, hour: 11, minutes: 1 },
		]);
		expect(result.dailyRows).toEqual([
			{ day: "2026-01-05", minutes: 1, playCount: 1 },
			{ day: "2026-01-06", minutes: 2, playCount: 2 },
			{ day: "2026-01-12", minutes: 1, playCount: 1 },
		]);
	});

	test("covers each day of a 365-day window in calendar order", async () => {
		await seedTitle(factory.getClient());
		const plays = Array.from({ length: 365 }, (_, index) => distributionPlay(`wh-day-${index}`, new Date(2026, 0, 1 + index, 10), 60));
		await factory.getClient().insert(schema.watchedHistory).values(plays);

		const result = await watchedHistoryRepository.findGlobalAnalytics({ since: new Date(2025, 11, 1), minInterruptedSeconds: 60 });

		expect(result.hourlyRows).toEqual([
			{ dayOfWeek: 0, hour: 10, minutes: 52 },
			{ dayOfWeek: 1, hour: 10, minutes: 52 },
			{ dayOfWeek: 2, hour: 10, minutes: 52 },
			{ dayOfWeek: 3, hour: 10, minutes: 52 },
			{ dayOfWeek: 4, hour: 10, minutes: 53 },
			{ dayOfWeek: 5, hour: 10, minutes: 52 },
			{ dayOfWeek: 6, hour: 10, minutes: 52 },
		]);
		expect(result.dailyRows).toHaveLength(365);
		expect(result.dailyRows[0]).toEqual({ day: "2026-01-01", minutes: 1, playCount: 1 });
		expect(result.dailyRows[31]).toEqual({ day: "2026-02-01", minutes: 1, playCount: 1 });
		expect(result.dailyRows[364]).toEqual({ day: "2026-12-31", minutes: 1, playCount: 1 });
	});
});

describe("global analytics distribution calendar edges", () => {
	// America/New_York springs forward on 2026-03-08 and falls back on 2026-11-01.
	useTimeZone("America/New_York");

	function calendarPlay(id: string, watchedAt: Date, durationWatched: number) {
		return { id, profileId: "profile-1", mediaFileId: "mf-1", durationWatched, isFullWatch: false, watchedAt };
	}

	test("returns no distribution rows when the window has no plays", async () => {
		await seedTitle(factory.getClient());

		const result = await watchedHistoryRepository.findGlobalAnalytics({ since: new Date(2026, 0, 1), minInterruptedSeconds: 60 });

		expect(result.hourlyRows).toEqual([]);
		expect(result.dailyRows).toEqual([]);
	});

	test("rounds a single half-minute play up in both buckets", async () => {
		await seedTitle(factory.getClient());
		await factory
			.getClient()
			.insert(schema.watchedHistory)
			.values([calendarPlay("wh-single", new Date(2026, 0, 15, 11), 30)]);

		const result = await watchedHistoryRepository.findGlobalAnalytics({ since: new Date(2026, 0, 1), minInterruptedSeconds: 60 });

		expect(result.hourlyRows).toEqual([{ dayOfWeek: 4, hour: 11, minutes: 1 }]);
		expect(result.dailyRows).toEqual([{ day: "2026-01-15", minutes: 1, playCount: 1 }]);
	});

	test("merges the repeated fall-back hour into one local day", async () => {
		await seedTitle(factory.getClient());
		await factory
			.getClient()
			.insert(schema.watchedHistory)
			.values([
				calendarPlay("wh-fall-edt", new Date("2026-11-01T05:30:00Z"), 3_600),
				calendarPlay("wh-fall-est", new Date("2026-11-01T06:30:00Z"), 1_800),
				calendarPlay("wh-fall-after", new Date("2026-11-01T07:30:00Z"), 60),
			]);

		const result = await watchedHistoryRepository.findGlobalAnalytics({ since: new Date(2026, 10, 1), minInterruptedSeconds: 60 });

		expect(result.hourlyRows).toEqual([
			{ dayOfWeek: 0, hour: 1, minutes: 90 },
			{ dayOfWeek: 0, hour: 2, minutes: 1 },
		]);
		expect(result.dailyRows).toEqual([{ day: "2026-11-01", minutes: 91, playCount: 3 }]);
	});

	test("lands the spring-forward gap play in the hour after the skipped hour", async () => {
		await seedTitle(factory.getClient());
		await factory
			.getClient()
			.insert(schema.watchedHistory)
			.values([
				calendarPlay("wh-spring-before", new Date(2026, 2, 8, 1, 30), 3_600),
				calendarPlay("wh-spring-gap", new Date(2026, 2, 8, 2, 30), 1_800),
				calendarPlay("wh-spring-after", new Date(2026, 2, 8, 3, 30), 60),
			]);

		const result = await watchedHistoryRepository.findGlobalAnalytics({ since: new Date(2026, 2, 1), minInterruptedSeconds: 60 });

		expect(result.hourlyRows).toEqual([
			{ dayOfWeek: 0, hour: 1, minutes: 60 },
			{ dayOfWeek: 0, hour: 3, minutes: 31 },
		]);
		expect(result.dailyRows).toEqual([{ day: "2026-03-08", minutes: 91, playCount: 3 }]);
	});

	test("keeps leap day and the year boundary on their own local days", async () => {
		await seedTitle(factory.getClient());
		await factory
			.getClient()
			.insert(schema.watchedHistory)
			.values([
				calendarPlay("wh-leap", new Date(2024, 1, 29, 10), 30),
				calendarPlay("wh-after-leap", new Date(2024, 2, 1, 10), 60),
				calendarPlay("wh-year-end", new Date(2025, 11, 31, 23), 3_600),
				calendarPlay("wh-year-start", new Date(2026, 0, 1, 0), 61),
			]);

		const result = await watchedHistoryRepository.findGlobalAnalytics({ since: new Date(2024, 0, 1), minInterruptedSeconds: 60 });

		expect(result.hourlyRows).toEqual([
			{ dayOfWeek: 3, hour: 23, minutes: 60 },
			{ dayOfWeek: 4, hour: 0, minutes: 1 },
			{ dayOfWeek: 4, hour: 10, minutes: 1 },
			{ dayOfWeek: 5, hour: 10, minutes: 1 },
		]);
		expect(result.dailyRows).toEqual([
			{ day: "2024-02-29", minutes: 1, playCount: 1 },
			{ day: "2024-03-01", minutes: 1, playCount: 1 },
			{ day: "2025-12-31", minutes: 60, playCount: 1 },
			{ day: "2026-01-01", minutes: 1, playCount: 1 },
		]);
	});
});
