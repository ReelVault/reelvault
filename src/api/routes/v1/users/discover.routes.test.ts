import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { discoverSnapshotStore } from "@/services/users/discover/discover-snapshot.store";
import type { DiscoverView } from "@/services/users/discover/discover-snapshot.types";
import { discoverService } from "@/services/users/discover/discover.service";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import {
	insertDefaultList,
	insertEpisodes,
	insertGenres,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertPlaybackProgress,
	insertProfiles,
	insertSeasons,
	insertUsers,
	insertWatchedHistory,
} from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { calendarRoutes, discoverRoutes } from "./discover.routes";

interface Card {
	id: string;
	type: string;
	title: string;
	subtitle: string | null;
	imagePath: string | null;
	year: number | null;
	airDate: string | null;
	seasonNumber: number | null;
	episodeNumber: number | null;
	absoluteNumber: number | null;
	available: boolean;
}

interface PageBody {
	data: Card[];
	page: number;
	limit: number;
	total: number;
	totalPages: number;
	hasMore: boolean;
	code?: string;
}

interface PickBody extends Card {
	reason?: string;
	source?: string;
	code?: string;
}

const app = new Elysia({ prefix: "/v1" }).use(domainErrorsMiddleware).use(discoverRoutes).use(calendarRoutes);
const db = useTestDatabase();

async function noopEnqueue(): Promise<void> {
	await Promise.resolve();
	// The route test asserts the header, not the queue.
}
const stubs: Array<{ restore(): void }> = [];

function signIn(userId = "user-1"): void {
	stubs.push(stubSignedInSession(userId));
}

async function get(path: string, profileId = "profile-1"): Promise<{ status: number; body: PageBody }> {
	const response = await app.handle(
		new Request(`http://localhost${path}`, { headers: { authorization: "Bearer test", "x-profile-id": profileId } }),
	);

	return { status: response.status, body: (await response.json()) as PageBody };
}

async function getPick(path: string, profileId = "profile-1"): Promise<{ status: number; body: PickBody }> {
	const response = await app.handle(
		new Request(`http://localhost${path}`, { headers: { authorization: "Bearer test", "x-profile-id": profileId } }),
	);

	return { status: response.status, body: (await response.json()) as PickBody };
}

async function seedLibrary(id: string, type: "movies" | "tv_shows"): Promise<void> {
	await insertLibraries(db.client(), { id, name: id, type });
}

async function seedMovie(id: string, title: string, releaseDate: string, libraryId: string): Promise<string> {
	await insertMetadata(db.client(), { id, stableKey: `movie:${id}`, title, type: "movie", releaseDate });
	await db
		.client()
		.insert(schema.movies)
		.values({ id: `movie-row-${id}`, stableKey: `movie:${id}`, metadataId: id });
	const [file] = await insertMediaFiles(db.client(), {
		libraryId,
		metadataId: id,
		movieId: `movie-row-${id}`,
		fileName: `${id}.mkv`,
		filePath: `/movies/${id}.mkv`,
	});

	if (file === undefined) throw new Error("Expected the media file insert to return a row");

	return file.id;
}

interface EpisodeSeed {
	id: string;
	title: string;
	airDate: string;
	episodeNumber: number;
	seasonNumber?: number;
	absoluteNumber?: number;
	file?: boolean;
	libraryId?: string;
}

async function seedSeries(id: string, title: string, libraryId: string, episodes: EpisodeSeed[]): Promise<void> {
	await insertMetadata(db.client(), { id, stableKey: `show:${id}`, title, type: "tv_show", releaseDate: "2019-01-01" });
	for (const episode of episodes) {
		const seasonId = `season-${id}-${episode.seasonNumber ?? 1}`;
		const existing = await db.client().select({ id: schema.seasons.id }).from(schema.seasons).where(eq(schema.seasons.id, seasonId));
		if (existing.length === 0) {
			await insertSeasons(db.client(), {
				id: seasonId,
				stableKey: `season:${id}:${episode.seasonNumber ?? 1}`,
				metadataId: id,
				seasonNumber: episode.seasonNumber ?? 1,
			});
		}
		await insertEpisodes(db.client(), {
			id: episode.id,
			stableKey: `episode:${episode.id}`,
			seasonId,
			title: episode.title,
			airDate: episode.airDate,
			episodeNumber: episode.episodeNumber,
			absoluteNumber: episode.absoluteNumber,
		});
		if (episode.file) {
			await insertMediaFiles(db.client(), {
				libraryId: episode.libraryId ?? libraryId,
				metadataId: id,
				episodeId: episode.id,
				fileName: `${episode.id}.mkv`,
				filePath: `/tv/${episode.id}.mkv`,
			});
		}
	}
}

/** Stores one freshly seeded movie in every discover section of profile-1's snapshot; returns the snapshot directory. */
async function storeDiscoverCard(): Promise<string> {
	const directory = mkdtempSync(join(tmpdir(), "rv-discover-state-"));
	discoverSnapshotStore.setDirectory(() => directory);
	discoverService.setRefreshEnqueuer(noopEnqueue);
	discoverService.clearCache();
	await seedMovie("movie-state", "State Movie", "2026-01-01", "lib-1");
	const kinds = ["poster", "backdrop"] as const;
	await db
		.client()
		.insert(schema.images)
		.values(
			kinds.map((kind) => ({ id: `img-${kind}`, stableKey: `img-${kind}`, localPath: `/img/${kind}.jpg`, contentType: "image/jpeg" })),
		);
	await db
		.client()
		.insert(schema.metadataImages)
		.values(kinds.map((kind) => ({ metadataId: "movie-state", imageId: `img-${kind}`, imageType: kind })));
	await db.client().update(schema.metadata).set({ latestMediaCreatedAt: new Date() }).where(eq(schema.metadata.id, "movie-state"));
	await insertGenres(db.client(), { id: "genre-state", stableKey: "genre:state", name: "Drama" });
	await db.client().insert(schema.metadataGenres).values({ metadataId: "movie-state", genreId: "genre-state" });
	const [card] = (await metadataRepository.findRecentlyAddedByTypes(["movie"], 1)).get("movie") ?? [];
	if (card === undefined) throw new Error("Expected the seeded movie");
	await discoverSnapshotStore.put(
		"profile-1",
		{
			recentlyAddedMovies: [card],
			recentlyAddedShows: [],
			recommendations: [card],
			recommendedMovies: [card],
			recommendedShows: [],
			recommendationReasons: [{ metadataId: "movie-state", kind: "popular" }],
			trending: [card],
		},
		false,
	);

	return directory;
}

function restoreDiscoverSnapshot(directory: string): void {
	discoverSnapshotStore.setDirectory(() => serverConfig.paths.cache);
	discoverService.setRefreshEnqueuer(undefined);
	discoverService.clearCache();
	rmSync(directory, { recursive: true, force: true });
}

interface DiscoverRow {
	id: string;
	title: string;
	images?: Array<{ imageType: string }>;
	genres?: Array<{ name: string }>;
	state?: { inDefaultList: boolean; status: string; progressPercent: number | null };
}

const CORE_ROW_KEYS = [
	"contentRating",
	"createdAt",
	"id",
	"latestMediaCreatedAt",
	"newContent",
	"originCountry",
	"originalTitle",
	"overview",
	"releaseDate",
	"runtimeSeconds",
	"status",
	"tagline",
	"title",
	"type",
	"updatedAt",
] as const;

interface PopularBody {
	items: Array<{ metadata: DiscoverRow }>;
	code?: string;
}

async function getPopular(path: string): Promise<{ status: number; body: PopularBody }> {
	const response = await app.handle(
		new Request(`http://localhost/v1/discover/${path}`, { headers: { authorization: "Bearer test", "x-profile-id": "profile-1" } }),
	);

	return { status: response.status, body: (await response.json()) as PopularBody };
}

async function getDiscoverList(path: string): Promise<{ status: number; body: { data: DiscoverRow[]; reasons?: unknown; code?: string } }> {
	const response = await app.handle(
		new Request(`http://localhost/v1/discover/${path}`, { headers: { authorization: "Bearer test", "x-profile-id": "profile-1" } }),
	);

	return { status: response.status, body: (await response.json()) as { data: DiscoverRow[]; reasons?: unknown; code?: string } };
}

beforeEach(async () => {
	invalidateResponseBodies();
	clearRateLimitBuckets();
	profilesRepository.invalidateCached("profile-1");
	profilesRepository.invalidateCached("profile-2");
	await insertUsers(db.client(), [
		{ id: "user-1", name: "Ada", email: "ada@example.test", emailVerified: true },
		{ id: "user-2", name: "Bob", email: "bob@example.test", emailVerified: true },
	]);
	await insertProfiles(db.client(), [
		{ id: "profile-1", userId: "user-1", name: "Main" },
		{ id: "profile-2", userId: "user-2", name: "Other" },
	]);
	await seedLibrary("lib-1", "movies");
	await seedLibrary("lib-2", "tv_shows");
});

afterEach(() => {
	setSystemTime();
	for (const stub of stubs.splice(0)) stub.restore();
	invalidateResponseBodies();
	profilesRepository.invalidateCached("profile-1");
	profilesRepository.invalidateCached("profile-2");
	clearRateLimitBuckets();
});

test("refuses an anonymous calendar request", async () => {
	const { status, body } = await get("/v1/calendar?from=2026-12-01&to=2026-12-31");

	expect(status).toBe(401);
	expect(body.code).toBe("auth.session_invalid");
});

test("returns release and air dates inside a literal range", async () => {
	signIn();
	await seedMovie("movie-in", "Interior", "2026-12-10", "lib-1");
	await seedMovie("movie-out", "December Later", "2026-12-31", "lib-1");
	await seedSeries("show-in", "Serial", "lib-1", [
		{ id: "ep-in", title: "Premiere", airDate: "2026-12-20", seasonNumber: 2, episodeNumber: 3, absoluteNumber: 15, file: true },
	]);

	const { status, body } = await get("/v1/calendar?from=2026-12-01&to=2026-12-30");

	expect(status).toBe(200);
	expect(body.data.map((item) => item.id)).toEqual(["movie-in", "ep-in"]);
	expect(body.data[1]).toEqual({
		id: "ep-in",
		type: "episode",
		title: "Premiere",
		subtitle: "Serial",
		imagePath: null,
		year: 2019,
		airDate: "2026-12-20",
		seasonNumber: 2,
		episodeNumber: 3,
		absoluteNumber: 15,
		available: true,
	});
});

test("includes titles on both inclusive range boundaries", async () => {
	signIn();
	await seedMovie("movie-before", "Before", "2026-11-30", "lib-1");
	await seedMovie("movie-start", "First", "2026-12-01", "lib-1");
	await seedMovie("movie-end", "Last", "2026-12-31", "lib-1");

	const { status, body } = await get("/v1/calendar?from=2026-12-01&to=2026-12-31");

	expect(status).toBe(200);
	expect(body.data.map((item) => item.title)).toEqual(["First", "Last"]);
});

test("scopes the calendar to the requested library", async () => {
	signIn();
	await seedMovie("movie-a", "Library A", "2026-12-02", "lib-1");
	await seedMovie("movie-b", "Library B", "2026-12-03", "lib-2");
	await seedSeries("show-a", "Show A", "lib-1", [
		{ id: "ep-a", title: "A1", airDate: "2026-12-04", episodeNumber: 1, file: true },
		{ id: "ep-orphan", title: "Orphan", airDate: "2026-12-05", episodeNumber: 2 },
	]);
	// A series with no file in any library must not contribute episodes.
	await seedSeries("show-ghost", "Ghost", "lib-1", [{ id: "ep-ghost", title: "Ghost", airDate: "2026-12-06", episodeNumber: 1 }]);

	const scoped = await get("/v1/calendar?from=2026-12-01&to=2026-12-31&libraryId=lib-1");
	const all = await get("/v1/calendar?from=2026-12-01&to=2026-12-31&type=episode");

	expect(scoped.status).toBe(200);
	expect(scoped.body.data.map((item) => item.id)).toEqual(["movie-a", "ep-a", "ep-orphan"]);
	expect(all.status).toBe(200);
	expect(all.body.data.map((item) => item.id)).toEqual(["ep-a", "ep-orphan"]);
});

test("marks an episode as unavailable when only its series has a file", async () => {
	signIn();
	await seedSeries("show-future", "Future Show", "lib-1", [
		{ id: "ep-present", title: "Here", airDate: "2026-11-01", episodeNumber: 1, file: true },
		{ id: "ep-future", title: "Not Here", airDate: "2026-12-15", episodeNumber: 2 },
	]);

	const { status, body } = await get("/v1/calendar?from=2026-12-01&to=2026-12-31&type=episode");

	expect(status).toBe(200);
	expect(body.data).toEqual([
		{
			id: "ep-future",
			type: "episode",
			title: "Not Here",
			subtitle: "Future Show",
			imagePath: null,
			year: 2019,
			airDate: "2026-12-15",
			seasonNumber: 1,
			episodeNumber: 2,
			absoluteNumber: null,
			available: false,
		},
	]);
});

test("pages the calendar by date with the id as tiebreaker", async () => {
	signIn();
	await seedMovie("cal-c", "Third", "2026-12-01", "lib-1");
	await seedMovie("cal-a", "First", "2026-12-01", "lib-1");
	await seedMovie("cal-b", "Second", "2026-12-01", "lib-1");

	const { status, body } = await get("/v1/calendar?from=2026-12-01&to=2026-12-31&limit=2&page=2");

	expect(status).toBe(200);
	expect(body).toMatchObject({ page: 2, limit: 2, total: 3, totalPages: 2, hasMore: false });
	expect(body.data.map((item) => item.id)).toEqual(["cal-c"]);
});

test("refuses a discover or calendar limit outside the 1–50 bounds and accepts them", async () => {
	signIn();

	for (const path of [
		"/v1/discover/recommendations?limit=0",
		"/v1/discover/recommendations?limit=51",
		"/v1/discover/trending?limit=0",
		"/v1/discover/recently-added?limit=51",
		"/v1/calendar?limit=0",
		"/v1/calendar?limit=51",
	]) {
		const { status, body } = await get(path);

		expect(status).toBe(400);
		expect(body.code).toBe("validation.invalid_request");
	}

	const atBounds = await get("/v1/calendar?limit=50");
	const atMinimum = await get("/v1/discover/trending?limit=1");

	expect(atBounds.status).toBe(200);
	expect(atBounds.body.limit).toBe(50);
	expect(atMinimum.status).toBe(200);
});

test("refuses a calendar page or limit outside its bounds and accepts them at the bounds", async () => {
	signIn();

	for (const path of ["/v1/calendar?page=0", "/v1/calendar?page=abc", "/v1/calendar?limit=99"]) {
		const { status, body } = await get(path);

		expect(status).toBe(400);
		expect(body.code).toBe("validation.invalid_request");
	}

	const atBounds = await get("/v1/calendar?page=1&limit=50");

	expect(atBounds.status).toBe(200);
	expect(atBounds.body.page).toBe(1);
	expect(atBounds.body.limit).toBe(50);
});

test("returns an empty page for a range without dates", async () => {
	signIn();
	await seedMovie("movie-in", "Interior", "2026-12-10", "lib-1");

	const { status, body } = await get("/v1/calendar?from=2030-01-01&to=2030-01-31");

	expect(status).toBe(200);
	expect(body).toMatchObject({ data: [], page: 1, limit: 20, total: 0, totalPages: 0, hasMore: false });
});

test("rejects inverted, overlong and impossible date ranges", async () => {
	signIn();

	const inverted = await get("/v1/calendar?from=2026-12-31&to=2026-12-01");
	const overlong = await get("/v1/calendar?from=2026-01-01&to=2027-12-31");
	const impossible = await get("/v1/calendar?from=2026-13-01&to=2026-12-31");

	expect(inverted.status).toBe(400);
	expect(inverted.body.code).toBe("validation.invalid_date_range");
	expect(overlong.status).toBe(400);
	expect(overlong.body.code).toBe("validation.invalid_date_range");
	expect(impossible.status).toBe(400);
	expect(impossible.body.code).toBe("validation.invalid_date");
});

test("filters the calendar by title type", async () => {
	signIn();
	await seedMovie("movie-in", "Interior", "2026-12-10", "lib-1");
	await seedSeries("show-in", "Serial", "lib-1", [{ id: "ep-in", title: "Premiere", airDate: "2026-12-20", episodeNumber: 1, file: true }]);

	const movies = await get("/v1/calendar?from=2026-12-01&to=2026-12-31&type=movie");
	const episodes = await get("/v1/calendar?from=2026-12-01&to=2026-12-31&type=episode");

	expect(movies.status).toBe(200);
	expect(movies.body.data.map((item) => item.id)).toEqual(["movie-in"]);
	expect(episodes.status).toBe(200);
	expect(episodes.body.data.map((item) => item.id)).toEqual(["ep-in"]);
});

test("refuses an anonymous random request", async () => {
	const { status, body } = await getPick("/v1/discover/random?type=movie");

	expect(status).toBe(401);
	expect(body.code).toBe("auth.session_invalid");
});

test("returns one playable card with a reason and source", async () => {
	signIn();
	await seedMovie("pick-movie", "Pick Me", "2020-01-01", "lib-1");

	const { status, body } = await getPick("/v1/discover/random?type=movie");

	expect(status).toBe(200);
	expect(body).toEqual({
		id: "pick-movie",
		type: "movie",
		title: "Pick Me",
		subtitle: null,
		imagePath: null,
		year: 2020,
		airDate: "2020-01-01",
		seasonNumber: null,
		episodeNumber: null,
		absoluteNumber: null,
		available: true,
		reason: "random",
		source: "library",
	});
});

test("filters the random pick by title type", async () => {
	signIn();
	await seedMovie("pick-movie", "Pick Me", "2020-01-01", "lib-1");
	await seedSeries("pick-show", "Pick Show", "lib-1", [
		{ id: "pick-episode", title: "Pilot", airDate: "2021-02-03", episodeNumber: 1, file: true },
	]);

	const movie = await getPick("/v1/discover/random?type=movie");
	const episode = await getPick("/v1/discover/random?type=episode");

	expect(movie.status).toBe(200);
	expect(movie.body).toMatchObject({ id: "pick-movie", type: "movie" });
	expect(episode.status).toBe(200);
	expect(episode.body).toMatchObject({ id: "pick-episode", type: "episode", title: "Pilot", subtitle: "Pick Show", available: true });
});

test("only picks titles with media in the requested library", async () => {
	signIn();
	await seedMovie("pick-movie", "Pick Me", "2020-01-01", "lib-1");
	await insertMetadata(db.client(), {
		id: "no-file-movie",
		stableKey: "movie:no-file",
		title: "No File",
		type: "movie",
		releaseDate: "2020-01-01",
	});

	const anyLibrary = await getPick("/v1/discover/random?type=movie");
	const otherLibrary = await getPick("/v1/discover/random?type=movie&libraryId=lib-2");

	expect(anyLibrary.status).toBe(200);
	expect(anyLibrary.body.id).toBe("pick-movie");
	expect(otherLibrary.status).toBe(404);
	expect(otherLibrary.body.code).toBe("discover.random.no_candidates");
});

test("excludes a title in the profile's watched history from unwatched picks", async () => {
	signIn();
	const fileId = await seedMovie("watched-movie", "Watched", "2020-01-01", "lib-1");
	await insertWatchedHistory(db.client(), {
		id: "history-1",
		profileId: "profile-1",
		mediaFileId: fileId,
		watchedAt: new Date("2026-01-02T00:00:00.000Z"),
		durationWatched: 600,
		isFullWatch: true,
	});

	const { status, body } = await getPick("/v1/discover/random?type=movie&unwatched=true");

	expect(status).toBe(404);
	expect(body.code).toBe("discover.random.no_candidates");
});

test("excludes a title with saved progress from unwatched picks", async () => {
	signIn();
	const fileId = await seedMovie("progress-movie", "In Progress", "2020-01-01", "lib-1");
	await insertPlaybackProgress(db.client(), {
		id: "progress-1",
		profileId: "profile-1",
		mediaFileId: fileId,
		position: 120,
		duration: 600,
	});

	const { status, body } = await getPick("/v1/discover/random?type=movie&unwatched=true");

	expect(status).toBe(404);
	expect(body.code).toBe("discover.random.no_candidates");
});

test("scopes watched exclusion to the active profile", async () => {
	signIn("user-2");
	const fileId = await seedMovie("watched-movie", "Watched", "2020-01-01", "lib-1");
	await insertWatchedHistory(db.client(), {
		id: "history-1",
		profileId: "profile-1",
		mediaFileId: fileId,
		watchedAt: new Date("2026-01-02T00:00:00.000Z"),
		durationWatched: 600,
		isFullWatch: true,
	});

	const { status, body } = await getPick("/v1/discover/random?type=movie&unwatched=true", "profile-2");

	expect(status).toBe(200);
	expect(body).toMatchObject({ id: "watched-movie", reason: "unwatched", source: "library" });
});

test("filters the random pick by genre", async () => {
	signIn();
	await seedMovie("tagged-movie", "Tagged", "2020-01-01", "lib-1");
	await seedMovie("untagged-movie", "Untagged", "2020-01-02", "lib-1");
	await insertGenres(db.client(), { id: "genre-1", stableKey: "genre:one", name: "One" });
	await db.client().insert(schema.metadataGenres).values({ metadataId: "tagged-movie", genreId: "genre-1" });

	const { status, body } = await getPick("/v1/discover/random?type=movie&genreId=genre-1");

	expect(status).toBe(200);
	expect(body.id).toBe("tagged-movie");
});

test("returns a stable not-found code when no title qualifies", async () => {
	signIn();

	const { status, body } = await getPick("/v1/discover/random?type=movie&unwatched=true");

	expect(status).toBe(404);
	expect(body.code).toBe("discover.random.no_candidates");
});

test("exposes staleness of a served snapshot on the response header", async () => {
	const directory = mkdtempSync(join(tmpdir(), "rv-discover-route-"));
	discoverSnapshotStore.setDirectory(() => directory);
	discoverService.setRefreshEnqueuer(noopEnqueue);
	discoverService.clearCache();
	const view: DiscoverView = {
		recentlyAddedMovies: [],
		recentlyAddedShows: [],
		recommendations: [],
		recommendedMovies: [],
		recommendedShows: [],
		recommendationReasons: [],
		trending: [],
	};
	await discoverSnapshotStore.put("profile-1", view, true);
	signIn();

	try {
		const response = await app.handle(
			new Request("http://localhost/v1/discover/recommendations", {
				headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
			}),
		);

		expect(response.status).toBe(200);
		expect(response.headers.get("X-Discover-Stale")).toBe("1");
	} finally {
		discoverSnapshotStore.setDirectory(() => serverConfig.paths.cache);
		discoverService.setRefreshEnqueuer(undefined);
		discoverService.clearCache();
		rmSync(directory, { recursive: true, force: true });
	}
});

test("keeps the new-content fields on every discover list", async () => {
	const latestMediaCreatedAt = new Date("2026-06-15T12:34:56.000Z");
	setSystemTime(new Date("2026-06-16T00:00:00.000Z"));
	const directory = mkdtempSync(join(tmpdir(), "rv-discover-new-content-"));
	discoverSnapshotStore.setDirectory(() => directory);
	discoverService.setRefreshEnqueuer(noopEnqueue);
	discoverService.clearCache();
	signIn();
	await seedMovie("movie-new", "Fresh", "2026-01-01", "lib-1");
	await db.client().update(schema.metadata).set({ latestMediaCreatedAt }).where(eq(schema.metadata.id, "movie-new"));
	const [card] = (await metadataRepository.findRecentlyAddedByTypes(["movie"], 1)).get("movie") ?? [];
	if (card === undefined) throw new Error("Expected the seeded movie");

	try {
		await discoverSnapshotStore.put(
			"profile-1",
			{
				recentlyAddedMovies: [card],
				recentlyAddedShows: [],
				recommendations: [card],
				recommendedMovies: [card],
				recommendedShows: [],
				recommendationReasons: [],
				trending: [card],
			},
			false,
		);

		const bodies: Record<string, Array<Record<string, unknown>>> = {};
		for (const path of ["recommendations", "trending", "recently-added?type=movie"]) {
			const response = await app.handle(
				new Request(`http://localhost/v1/discover/${path}`, { headers: { authorization: "Bearer test", "x-profile-id": "profile-1" } }),
			);
			expect(response.status).toBe(200);
			bodies[path] = ((await response.json()) as { data: Array<Record<string, unknown>> }).data;
		}

		for (const list of Object.values(bodies)) {
			expect(list[0]).toMatchObject({
				id: "movie-new",
				newContent: "title",
				latestMediaCreatedAt: "2026-06-15T12:34:56.000Z",
			});
		}
	} finally {
		discoverSnapshotStore.setDirectory(() => serverConfig.paths.cache);
		discoverService.setRefreshEnqueuer(undefined);
		discoverService.clearCache();
		rmSync(directory, { recursive: true, force: true });
	}
});

test("adds the profile's watch state to every discover list with include=state", async () => {
	signIn();
	const directory = await storeDiscoverCard();
	await insertDefaultList(db.client(), { profileId: "profile-1", metadataId: "movie-state" });

	try {
		for (const path of ["recommendations?include=state", "trending?include=state", "recently-added?type=movie&include=state"]) {
			const { status, body } = await getDiscoverList(path);

			expect(status).toBe(200);
			expect(body.data[0]?.id).toBe("movie-state");
			expect(body.data[0]?.title).toBe("State Movie");
			expect(body.data[0]?.state).toEqual({ inDefaultList: true, status: "unwatched", progressPercent: null });
		}
	} finally {
		restoreDiscoverSnapshot(directory);
	}
});

test("leaves watch state out of every discover list unless it is asked for", async () => {
	signIn();
	const directory = await storeDiscoverCard();

	try {
		for (const path of ["recommendations", "trending", "recently-added?type=movie"]) {
			const { status, body } = await getDiscoverList(path);

			expect(status).toBe(200);
			expect(body.data[0]?.id).toBe("movie-state");
			expect(body.data[0]?.title).toBe("State Movie");
			expect(body.data[0]).not.toHaveProperty("state");
		}
	} finally {
		restoreDiscoverSnapshot(directory);
	}
});

test("returns exactly the core keys on every discover list by default", async () => {
	signIn();
	const directory = await storeDiscoverCard();

	try {
		for (const path of ["recommendations", "trending", "recently-added?type=movie"]) {
			const { status, body } = await getDiscoverList(path);

			expect(status).toBe(200);
			expect(body.data[0]?.id).toBe("movie-state");
			expect(Object.keys(body.data[0] ?? {}).toSorted()).toEqual([...CORE_ROW_KEYS]);
		}
	} finally {
		restoreDiscoverSnapshot(directory);
	}
});

test("adds exactly the images fragment with include=images and exactly the genres fragment with include=genres", async () => {
	signIn();
	const directory = await storeDiscoverCard();

	try {
		for (const path of ["recommendations", "trending", "recently-added?type=movie"]) {
			const separator = path.includes("?") ? "&" : "?";
			const withImages = await getDiscoverList(`${path}${separator}include=images`);
			const withGenres = await getDiscoverList(`${path}${separator}include=genres`);
			const withRating = await getDiscoverList(`${path}${separator}include=rating`);

			expect(withRating.status).toBe(200);
			expect(Object.keys(withRating.body.data[0] ?? {}).toSorted()).toEqual([...CORE_ROW_KEYS, "rating"].toSorted());
			expect(withImages.status).toBe(200);
			expect(Object.keys(withImages.body.data[0] ?? {}).toSorted()).toEqual([...CORE_ROW_KEYS, "images"].toSorted());
			expect(withImages.body.data[0]?.images?.map((image) => image.imageType).toSorted()).toEqual(["backdrop", "poster"]);
			expect(withGenres.status).toBe(200);
			expect(Object.keys(withGenres.body.data[0] ?? {}).toSorted()).toEqual([...CORE_ROW_KEYS, "genres"].toSorted());
			expect(withGenres.body.data[0]?.genres?.map((genre) => genre.name)).toEqual(["Drama"]);
		}
	} finally {
		restoreDiscoverSnapshot(directory);
	}
});

test("refuses an unknown include on the discover and popular lists", async () => {
	signIn();
	const directory = await storeDiscoverCard();

	try {
		const list = await getDiscoverList("recommendations?include=cast");
		const trending = await getDiscoverList("trending?include=reasons");
		const popular = await getPopular("popular?include=cast");

		expect({
			listStatus: list.status,
			listCode: list.body.code,
			trendingStatus: trending.status,
			trendingCode: trending.body.code,
			popularStatus: popular.status,
			popularCode: popular.body.code,
		}).toEqual({
			listStatus: 400,
			listCode: "validation.invalid_include",
			trendingStatus: 400,
			trendingCode: "validation.invalid_include",
			popularStatus: 400,
			popularCode: "validation.invalid_include",
		});
	} finally {
		restoreDiscoverSnapshot(directory);
	}
});

test("recommendations carry reasons alongside watch state when both are requested", async () => {
	signIn();
	const directory = await storeDiscoverCard();
	await insertDefaultList(db.client(), { profileId: "profile-1", metadataId: "movie-state" });

	try {
		const { status, body } = await getDiscoverList("recommendations?include=state,reasons");

		expect(status).toBe(200);
		expect(body.data[0]?.state).toEqual({ inDefaultList: true, status: "unwatched", progressPercent: null });
		expect(body.reasons).toEqual([{ metadataId: "movie-state", kind: "popular" }]);
	} finally {
		restoreDiscoverSnapshot(directory);
	}
});

test("keeps only the requested image kinds on every discover list", async () => {
	signIn();
	const directory = await storeDiscoverCard();

	try {
		const paths = ["recommendations?include=images", "trending?include=images", "recently-added?type=movie&include=images"];
		const kindsByPath: Record<string, string[] | undefined> = {};
		const posterKindsByPath: Record<string, string[] | undefined> = {};
		for (const path of paths) {
			const all = await getDiscoverList(path);
			const posterOnly = await getDiscoverList(`${path}&imageTypes=poster`);

			expect({ allStatus: all.status, posterStatus: posterOnly.status }).toEqual({ allStatus: 200, posterStatus: 200 });
			kindsByPath[path] = all.body.data[0]?.images?.map((image) => image.imageType).toSorted();
			posterKindsByPath[path] = posterOnly.body.data[0]?.images?.map((image) => image.imageType);
		}

		expect(kindsByPath).toEqual({
			"recommendations?include=images": ["backdrop", "poster"],
			"trending?include=images": ["backdrop", "poster"],
			"recently-added?type=movie&include=images": ["backdrop", "poster"],
		});
		expect(posterKindsByPath).toEqual({
			"recommendations?include=images": ["poster"],
			"trending?include=images": ["poster"],
			"recently-added?type=movie&include=images": ["poster"],
		});
	} finally {
		restoreDiscoverSnapshot(directory);
	}
});

test("keeps only the requested image kinds on the popular list", async () => {
	signIn();
	const fileId = await seedMovie("movie-popular", "Popular Movie", "2026-01-01", "lib-1");
	const kinds = ["poster", "backdrop"] as const;
	await db
		.client()
		.insert(schema.images)
		.values(
			kinds.map((kind) => ({
				id: `img-popular-${kind}`,
				stableKey: `img-popular-${kind}`,
				localPath: `/img/popular-${kind}.jpg`,
				contentType: "image/jpeg",
			})),
		);
	await db
		.client()
		.insert(schema.metadataImages)
		.values(kinds.map((kind) => ({ metadataId: "movie-popular", imageId: `img-popular-${kind}`, imageType: kind })));
	await db.client().insert(schema.playbackEvents).values({
		id: "event-popular",
		profileId: "profile-1",
		mediaFileId: fileId,
		metadataId: "movie-popular",
		sessionId: "session-popular",
		eventKind: "complete",
		createdAt: new Date(),
	});

	const plain = await getPopular("popular");
	const all = await getPopular("popular?include=images");
	const posterOnly = await getPopular("popular?include=images&imageTypes=poster");

	expect(plain.body.items[0]?.metadata).not.toHaveProperty("images");

	expect({
		allStatus: all.status,
		allKinds: all.body.items[0]?.metadata.images?.map((image) => image.imageType).toSorted(),
		posterStatus: posterOnly.status,
		posterKinds: posterOnly.body.items[0]?.metadata.images?.map((image) => image.imageType),
	}).toEqual({ allStatus: 200, allKinds: ["backdrop", "poster"], posterStatus: 200, posterKinds: ["poster"] });
});

test("refuses an unknown image kind on the discover and popular lists", async () => {
	signIn();
	const directory = await storeDiscoverCard();

	try {
		const list = await getDiscoverList("recommendations?imageTypes=banner");
		const popular = await getPopular("popular?imageTypes=banner");

		expect({
			listStatus: list.status,
			listCode: list.body.code,
			popularStatus: popular.status,
			popularCode: popular.body.code,
		}).toEqual({
			listStatus: 400,
			listCode: "validation.invalid_image_type",
			popularStatus: 400,
			popularCode: "validation.invalid_image_type",
		});
	} finally {
		restoreDiscoverSnapshot(directory);
	}
});
