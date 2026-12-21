import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { systemResourcesService } from "@/config/system-resources.service";
import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { insertGenres, insertMetadataCast, insertPeople, insertProfiles, insertVerifiedUser } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { runGlobalAnalytics, runInsights, runWrapped } from "./analytics-worker.runner";
import { findGlobalAnalytics } from "./analytics.reader";
import { computeInsights, computeWrapped } from "./insights.aggregator";

const db = useTestDatabase();
const DAY_SECONDS = 24 * 3600;

/** Profiles and titles the seeded plays reference; the compute joins through both. */
async function seedTitles(): Promise<string[]> {
	const client = db.client();
	await insertVerifiedUser(client, "user-1", "Ann");
	await insertProfiles(client, [
		{ id: "profile-1", userId: "user-1", name: "Ann" },
		{ id: "profile-2", userId: "user-1", name: "Bob" },
	]);
	const mediaFileIds: string[] = [];
	for (let index = 0; index < 6; index++) {
		mediaFileIds.push(await insertMovieMediaFile(client, `/movies/movie-${index}.mkv`, `movie-${index}`));
	}
	db.sqlite().run("update metadata set content_rating = 'R'");
	db.sqlite().run("update metadata set content_rating = 'NC-17' where id = 'movie-2'");
	await insertGenres(client, [{ id: "genre-1", stableKey: "genre:drama", name: "Drama" }]);
	await insertPeople(client, [{ id: "person-1", stableKey: "person:1", name: "Ann Actor" }]);
	await client.insert(schema.metadataGenres).values([
		{ metadataId: "movie-0", genreId: "genre-1" },
		{ metadataId: "movie-1", genreId: "genre-1" },
	]);
	await insertMetadataCast(client, [
		{ metadataId: "movie-0", personId: "person-1", role: "Actor" },
		{ metadataId: "movie-1", personId: "person-1", role: "Actor" },
	]);

	return mediaFileIds;
}

/**
 * Synthetic plays across the seeded profiles and titles, spread over 400 days so
 * the hour/day groups are many. Raw prepared inserts: 50k rows through the query
 * builder would dominate the test.
 */
function seedPlays(mediaFileIds: string[], count: number, interruptedCount = 200): void {
	const sqlite = db.sqlite();
	const nowSeconds = Math.floor(Date.now() / 1000);
	const insertPlay = sqlite.prepare(
		`insert into watched_history (id, media_file_id, profile_id, duration_watched, is_full_watch, is_manual, watched_at, created_at, updated_at)
		 values (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
	);
	const insertInterrupted = sqlite.prepare(
		`insert into interrupted_playback_sessions (id, profile_id, media_file_id, started_at, ended_at, played_seconds, furthest_position_seconds, duration_seconds, reason, created_at, updated_at)
		 values (?, ?, ?, ?, ?, ?, ?, ?, 'stopped', ?, ?)`,
	);
	sqlite.transaction(() => {
		for (let index = 0; index < count; index++) {
			const watchedAt = nowSeconds - ((index * 617) % (400 * DAY_SECONDS));
			insertPlay.run(
				`play-${index}`,
				mediaFileIds[index % mediaFileIds.length]!,
				index % 2 === 0 ? "profile-1" : "profile-2",
				(index * 97) % 7200,
				index % 4 === 0 ? 1 : 0,
				watchedAt,
				watchedAt,
				watchedAt,
			);
		}
		for (let index = 0; index < interruptedCount; index++) {
			const endedAt = nowSeconds - ((index * 911) % (400 * DAY_SECONDS));
			const playedSeconds = 60 + ((index * 53) % 3600);
			insertInterrupted.run(
				`interrupted-${index}`,
				index % 2 === 0 ? "profile-1" : "profile-2",
				mediaFileIds[index % mediaFileIds.length]!,
				endedAt - playedSeconds,
				endedAt,
				playedSeconds,
				playedSeconds,
				playedSeconds + 600,
				endedAt,
				endedAt,
			);
		}
	})();
}

/** The database file the worker opens read-only, exactly the test's own database. */
function databasePath(): string {
	return db.sqlite().filename;
}

/**
 * Samples the event loop at 1 ms while `run` executes: the longest gap between
 * timer callbacks is the largest span the work held the loop.
 */
async function sampleEventLoop(run: () => Promise<unknown>): Promise<{ wallMs: number; maxDelayMs: number }> {
	let last = performance.now();
	let maxDelayMs = 0;
	const timer = setInterval(() => {
		const now = performance.now();
		if (now - last > maxDelayMs) maxDelayMs = now - last;
		last = now;
	}, 1);
	await Bun.sleep(5);
	last = performance.now();
	const started = performance.now();
	await run();
	const wallMs = performance.now() - started;
	clearInterval(timer);
	const tail = performance.now() - last;
	if (tail > maxDelayMs) maxDelayMs = tail;

	return { wallMs, maxDelayMs };
}

describe("watched-history analytics worker", () => {
	test("computes the admin analytics off the event loop with the inline DTO", async () => {
		const mediaFileIds = await seedTitles();
		seedPlays(mediaFileIds, 50_000);
		const options = { since: new Date(Date.now() - 365 * DAY_SECONDS * 1000), minInterruptedSeconds: 60, topLimit: 10 };
		// The first task pays the worker's module graph; measure a warm one.
		await runGlobalAnalytics(options);

		const inline = await findGlobalAnalytics(db.client(), options);
		const inlineSample = await sampleEventLoop(() => findGlobalAnalytics(db.client(), options));
		let workerResult: Awaited<ReturnType<typeof runGlobalAnalytics>> | undefined;
		const workerSample = await sampleEventLoop(async () => {
			workerResult = await runGlobalAnalytics(options);
		});

		expect(workerResult).toStrictEqual(inline);
		// A compute that ran inline holds the loop for its own wall time; the worker's only main-thread
		// cost is the small reply, so the ratio separates the two by an order of magnitude.
		expect(workerSample.maxDelayMs).toBeLessThan(inlineSample.maxDelayMs / 4);
	});

	test("computes the insight page and wrapped view off the event loop with the inline DTO", async () => {
		const mediaFileIds = await seedTitles();
		seedPlays(mediaFileIds, 2_000);
		const now = new Date();
		const contentRatingPolicy = { allowedRatings: ["R"], includeUnrated: true };
		const concurrency = systemResourcesService.getRelationQueryConcurrency();

		for (const range of ["7d", "30d", "90d", "1y", "all"] as const) {
			const inline = await computeInsights(db.client(), { profileId: "profile-1", range, now, contentRatingPolicy, concurrency });
			expect(await runInsights({ profileId: "profile-1", range, now, contentRatingPolicy })).toStrictEqual(inline);
		}
		const inlineWrapped = await computeWrapped(db.client(), {
			profileId: "profile-1",
			year: now.getFullYear(),
			contentRatingPolicy,
			concurrency,
		});
		expect(await runWrapped({ profileId: "profile-1", year: now.getFullYear(), contentRatingPolicy })).toStrictEqual(inlineWrapped);
	});

	test("falls back to the inline compute when the worker cannot read the database", async () => {
		const mediaFileIds = await seedTitles();
		seedPlays(mediaFileIds, 500);
		const options = { since: new Date(Date.now() - 30 * DAY_SECONDS * 1000), minInterruptedSeconds: 60 };

		const fallback = await runGlobalAnalytics(options, { databasePath: join(databasePath(), "missing", "missing.sqlite") });

		expect(fallback).toStrictEqual(await findGlobalAnalytics(db.client(), options));
	});
});
