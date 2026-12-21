import { afterEach, beforeEach, expect, test } from "bun:test";

import { Value } from "@sinclair/typebox/value";
import { eq } from "drizzle-orm";
import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { apiRouter } from "@/api/routes/api.routes";
import { auth } from "@/integrations/better-auth/better-auth.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { sessionLifecycleService } from "@/modules/streaming/sessions/session-lifecycle.service";
import { providerService } from "@/plugins/capabilities/provider.service";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { apiKeysService } from "@/services/admin/access/api-keys.service";
import { adminService } from "@/services/admin/admin.service";
import { authService } from "@/services/auth/auth.service";
import { Api16DetailsViewResponseSchema } from "@/services/compat/api-1-6-details.schema";
import { serverCapabilitiesService } from "@/services/server/server-capabilities.service";
import { trickplayAdminService } from "@/services/trickplay/trickplay-admin.service";
import { logger } from "@/utils/logging/logger.utils";
import { isRecord } from "@/utils/types/type.utils";
import { mediaFilesRefreshAllWorker } from "@/workers/definitions/media/media-files-refresh-all.worker";
import { metadataRefreshWorker } from "@/workers/definitions/metadata/metadata-refresh.worker";
import { workerService } from "@/workers/worker.service";

import { stubSignedInSession } from "../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import {
	insertCollections,
	insertEpisodes,
	insertLibraries,
	insertLibraryPaths,
	insertMediaFiles,
	insertMetadata,
	insertMetadataProviders,
	insertNotifications,
	insertPeople,
	insertProfilePolicies,
	insertProfiles,
	insertProviders,
	insertSeasons,
	insertUsers,
	insertWorkerOperations,
	selectNotifications,
} from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { createLegacyApiRoutes } from "./api-1-6.routes";

const { client } = useTestDatabase();
const app = new Elysia()
	.use(domainErrorsMiddleware)
	.use(apiRouter)
	.use(createLegacyApiRoutes((request) => apiRouter.handle(request)));
const stubs: MethodStub[] = [];

beforeEach(async () => {
	profilesRepository.invalidateCached("profile-1");
	await insertUsers(client(), [
		{ id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true },
		{ id: "user-2", name: "Other", email: "other@example.com", emailVerified: true },
	]);
	await insertProfiles(client(), [
		{ id: "profile-1", userId: "user-1", name: "Default" },
		{ id: "profile-pin", userId: "user-1", name: "Guarded", pin: "hashed-pin" },
	]);
	await insertNotifications(client(), [
		{ id: "n-episode", userId: "user-1", profileId: "profile-1", type: "new_episode", title: "Episode", data: {} },
		{ id: "n-system", userId: "user-1", profileId: "profile-1", type: "system", title: "System", data: {} },
		{
			id: "n-read",
			userId: "user-1",
			profileId: "profile-1",
			type: "system",
			title: "Read",
			data: {},
			readAt: new Date("2026-01-01T00:00:00.000Z"),
		},
		{ id: "n-other", userId: "user-2", profileId: null, type: "new_episode", title: "Theirs", data: {} },
	]);
	stubs.push(stubSignedInSession("user-1"));
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	profilesRepository.invalidateCached("profile-1");
});

const SESSION_COOKIE = "better-auth.session_token=test; current_profile_id=profile-1";

/** A request as a 1.6 client sends it; the session itself is stubbed, the cookie only makes the request carry credentials. */
function legacy(method: string, path: string, body?: unknown, cookie: string | null = SESSION_COOKIE): Promise<Response> {
	const headers = new Headers();
	if (cookie) headers.set("cookie", cookie);
	// A 1.6 browser client sends Origin on state-changing requests; the guard requires it.
	headers.set("origin", "http://localhost");
	let payload: string | null = null;
	if (body !== undefined) {
		headers.set("content-type", "application/json");
		payload = JSON.stringify(body);
		headers.set("content-length", String(Buffer.byteLength(payload)));
	}

	return app.handle(new Request(`http://localhost/v1${path}`, { method, headers, body: payload }));
}

async function unreadIds(): Promise<string[]> {
	const rows = await selectNotifications(client());

	return rows
		.filter((row) => row.readAt === null)
		.map((row) => row.id)
		.toSorted();
}

test("the 1.6 unread count answers the caller's unread notifications as { count }", async () => {
	const response = await legacy("GET", "/notifications/unread-count");

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ count: 2 });
});

test("marking all notifications of one type read keeps the 1.6 { success } answer and leaves other types unread", async () => {
	const response = await legacy("PATCH", "/notifications", { all: true, type: "new_episode" });

	expect(await response.json()).toEqual({ success: true });
	expect(await unreadIds()).toEqual(["n-other", "n-system"]);
});

test("deleting a notification answers the 1.6 { deleted } count and removes only that row", async () => {
	const response = await legacy("DELETE", "/notifications/n-system");

	expect(await response.json()).toEqual({ deleted: 1 });
	expect((await selectNotifications(client())).map((row) => row.id).toSorted()).toEqual(["n-episode", "n-other", "n-read"]);
});

test("a legacy answer is flagged as deprecated", async () => {
	const response = await legacy("GET", "/notifications/unread-count");

	expect(response.headers.get("deprecation")).toBe("true");
});

test("the 1.6 full user read answers the user with its profiles", async () => {
	await insertUsers(client(), {
		id: "admin-full",
		name: "Admin Full",
		email: "admin-full@example.com",
		emailVerified: true,
		role: "admin",
	});
	await insertProfiles(client(), { id: "profile-full", userId: "admin-full", name: "Admin Full" });
	for (const stub of stubs.splice(0)) stub.restore();
	stubs.push(stubSignedInSession("admin-full", "admin"));
	// A session token of its own: the session resolver caches by token, and user-1 already used "test".
	const cookie = "better-auth.session_token=admin-full-test; current_profile_id=profile-full";

	const response = await legacy("GET", "/admin/users/user-1/full", undefined, cookie);
	const body = await response.json();

	expect(response.status).toBe(200);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(body.user.id).toBe("user-1");
	expect(body.user.email).toBe("viewer@example.com");
	expect(body.profiles.map((profile: { id: string }) => profile.id).toSorted()).toEqual(["profile-1", "profile-pin"]);
	expect(body.profiles.map((profile: { name: string }) => profile.name).toSorted()).toEqual(["Default", "Guarded"]);
});

test("a legacy route refuses an unauthenticated caller like its 1.7 route does", async () => {
	const response = await legacy("GET", "/notifications/unread-count", undefined, null);

	expect(response.status).toBe(401);
});

const MOVIE_ID = "movie-1";

/** One movie with one file; returns the file id. */
async function seedMovie(): Promise<string> {
	await insertLibraries(client(), { id: "lib-1", name: "Films", type: "movies" });
	await insertMetadata(client(), {
		id: MOVIE_ID,
		stableKey: `movie:${MOVIE_ID}`,
		title: "Movie",
		type: "movie",
		releaseDate: "2020-01-01",
	});
	await client()
		.insert(schema.movies)
		.values({ id: "movie-row-1", stableKey: `movie:${MOVIE_ID}`, metadataId: MOVIE_ID });
	const [file] = await insertMediaFiles(client(), {
		libraryId: "lib-1",
		metadataId: MOVIE_ID,
		movieId: "movie-row-1",
		fileName: "movie.mkv",
		filePath: "/movies/movie.mkv",
	});
	if (file === undefined) throw new Error("Expected the media file insert to return a row");

	return file.id;
}

test("the 1.6 bootstrap composes the viewer from the 1.7 resources for a signed-in caller", async () => {
	const response = await legacy("GET", "/bootstrap");
	const body = await response.json();

	expect(response.status).toBe(200);
	expect(body.setup.next).toBe("app");
	expect(body.session.user.id).toBe("user-1");
	expect(body.session.profile.id).toBe("profile-1");
	expect(body.session.profileSelectionRequired).toBe(false);
	expect(Object.keys(body.navigation).toSorted()).toEqual(["admin", "hidden", "pluginPages", "user"]);
	expect(body.preferences.effective).toBeObject();
});

test("the 1.6 bootstrap answers a caller without a session with session null and an empty navigation", async () => {
	const response = await legacy("GET", "/bootstrap", undefined, null);
	const body = await response.json();

	expect(body.session).toBeNull();
	expect(body.navigation).toEqual({ admin: [], user: [], hidden: [], pluginPages: [] });
	expect(body.preferences).toBeNull();
});

test("a profile's PIN status answers { hasPin } from the profile", async () => {
	const guarded = await legacy("GET", "/profiles/profile-pin/pin");
	const open = await legacy("GET", "/profiles/profile-1/pin");

	expect(await guarded.json()).toEqual({ hasPin: true });
	expect(await open.json()).toEqual({ hasPin: false });
});

test("marking files watched through the 1.6 bulk route is visible through the 1.6 watched check", async () => {
	const fileId = await seedMovie();
	const before = await (await legacy("GET", `/me/watched-history/${MOVIE_ID}/watched`)).json();

	const marked = await legacy("POST", "/me/watch-state/bulk", { mediaFileIds: [fileId], watched: true });
	const afterMark = await (await legacy("GET", `/me/watched-history/${MOVIE_ID}/watched`)).json();
	await legacy("POST", "/me/watch-state/bulk", { mediaFileIds: [fileId], watched: false });
	const afterUnmark = await (await legacy("GET", `/me/watched-history/${MOVIE_ID}/watched`)).json();

	expect(await marked.json()).toEqual({ updated: 1 });
	expect([before, afterMark, afterUnmark]).toEqual([{ watched: false }, { watched: true }, { watched: false }]);
});

test("a 1.6 rating creates the rating the 1.7 route stores for the title", async () => {
	await seedMovie();

	const response = await legacy("POST", "/me/ratings", { metadataId: MOVIE_ID, rating: 2 });
	const body = await response.json();

	expect(body).toMatchObject({ metadataId: MOVIE_ID, profileId: "profile-1", rating: 2 });
});

test("a 1.6 rating with only the exact value stores the bucket it converts to", async () => {
	await seedMovie();

	const response = await legacy("POST", "/me/ratings", { metadataId: MOVIE_ID, ratingValue: 8.5 });
	const body = await response.json();

	expect(response.status).toBe(200);
	expect(body).toMatchObject({ metadataId: MOVIE_ID, profileId: "profile-1", rating: 2 });
	expect(await client().select().from(schema.userRatings)).toMatchObject([{ profileId: "profile-1", metadataId: MOVIE_ID, rating: 2 }]);
});

test("a 1.6 rating with both fields stores the explicit bucket", async () => {
	await seedMovie();

	const response = await legacy("POST", "/me/ratings", { metadataId: MOVIE_ID, rating: 0, ratingValue: 9 });
	const body = await response.json();

	expect(response.status).toBe(200);
	expect(body).toMatchObject({ metadataId: MOVIE_ID, profileId: "profile-1", rating: 0 });
	expect(await client().select().from(schema.userRatings)).toMatchObject([{ profileId: "profile-1", metadataId: MOVIE_ID, rating: 0 }]);
});

test("a 1.6 watchlist add answers { success } and puts the title on the watchlist", async () => {
	await seedMovie();

	const response = await legacy("POST", "/me/watchlist", { metadataId: MOVIE_ID });
	const stored = await (await legacy("GET", `/me/watchlist/${MOVIE_ID}`)).json();

	expect(await response.json()).toEqual({ success: true });
	expect(stored).toEqual({ inWatchlist: true });
});

test("releasing the caller's playback sessions answers how many were closed", async () => {
	const response = await legacy("DELETE", "/playback-sessions/mine");

	expect(await response.json()).toEqual({ closed: 0 });
});

test("a playlist made through the 1.6 routes is listed and removed with the 1.6 { success } answer", async () => {
	const created = await (await legacy("POST", "/playlists", { name: "Weekend" })).json();

	const listed = await (await legacy("GET", "/playlists")).json();
	const removed = await legacy("DELETE", `/playlists/${created.id}`);
	const afterRemoval = await (await legacy("GET", "/playlists")).json();

	expect(created.name).toBe("Weekend");
	expect(listed.data.map((playlist: { id: string }) => playlist.id)).toEqual([created.id]);
	expect(await removed.json()).toEqual({ success: true });
	expect(afterRemoval.data).toEqual([]);
});

test("the 1.6 downloads bulk route runs the action it names and reports each job", async () => {
	const response = await legacy("POST", "/downloads/bulk", { action: "cancel", jobIds: ["missing-job"] });
	const body = await response.json();

	expect(body.results).toHaveLength(1);
	expect(body.results[0]).toMatchObject({ id: "missing-job", ok: false });
});

test("the 1.6 downloads list hides downloads above the profile ceiling like the 1.7 list", async () => {
	await insertLibraries(client(), { id: "lib-1", name: "Films", type: "movies" });
	await insertProfilePolicies(client(), {
		id: "policy-kids",
		name: "Kids",
		rules: { "content.restrictRatings": true, "content.allowedRatings": ["G"], "content.includeUnrated": false },
	});
	await client().update(schema.profiles).set({ policyId: "policy-kids" }).where(eq(schema.profiles.id, "profile-1"));
	profilesRepository.invalidateCached("profile-1");
	for (const [metadataId, rating] of [
		["movie-g", "G"],
		["movie-r", "R"],
	] as const) {
		await insertMetadata(client(), {
			id: metadataId,
			stableKey: `movie:${metadataId}`,
			title: metadataId,
			type: "movie",
			releaseDate: "2020-01-01",
			contentRating: rating,
		});
		await client()
			.insert(schema.movies)
			.values({ id: `movie-row-${metadataId}`, stableKey: `movie:${metadataId}`, metadataId });
		const [file] = await insertMediaFiles(client(), {
			libraryId: "lib-1",
			metadataId,
			movieId: `movie-row-${metadataId}`,
			fileName: `${metadataId}.mkv`,
			filePath: `/movies/${metadataId}.mkv`,
		});
		if (file === undefined) throw new Error("Expected the media file insert to return a row");
		await client()
			.insert(schema.downloads)
			.values({ id: `dl-${metadataId}`, profileId: "profile-1", mediaFileId: file.id, status: "completed" });
	}

	const response = await legacy("GET", "/downloads");
	const body = (await response.json()) as { data: Array<{ id: string }>; total: number };

	expect(response.status).toBe(200);
	expect(body.total).toBe(1);
	expect(body.data.map((job) => job.id)).toEqual(["dl-movie-g"]);
});

test("the 1.6 backup-code status answers { remaining } and is 0 while two-factor is off", async () => {
	const response = await legacy("GET", "/auth/two-factor/backup-codes");

	expect(await response.json()).toEqual({ remaining: 0 });
});

test("the 1.6 notifications list answers the caller's inbox as a plain array", async () => {
	const body = await (await legacy("GET", "/notifications")).json();

	expect(body.map((notification: { id: string }) => notification.id).toSorted()).toEqual(["n-episode", "n-read", "n-system"]);
});

test("the 1.6 playback progress of a title answers the 1.7 title aggregate", async () => {
	await seedMovie();

	const body = await (await legacy("GET", `/me/playback-progress/${MOVIE_ID}`)).json();

	expect(body).toMatchObject({ status: "unwatched", progress: null, completedEpisodes: 0 });
});

test("the 1.6 watchlist toggle adds a title the first time and removes it the second", async () => {
	await seedMovie();

	const first = await (await legacy("POST", "/me/watchlist/toggle", { metadataId: MOVIE_ID })).json();
	const onList = await (await legacy("GET", `/me/watchlist/${MOVIE_ID}`)).json();
	const second = await (await legacy("POST", "/me/watchlist/toggle", { metadataId: MOVIE_ID })).json();
	const offList = await (await legacy("GET", `/me/watchlist/${MOVIE_ID}`)).json();

	expect([first, second]).toEqual([{ added: true }, { added: false }]);
	expect([onList, offList]).toEqual([{ inWatchlist: true }, { inWatchlist: false }]);
});

test("the 1.6 status routes answer one entry per title from the 1.7 title state", async () => {
	const fileId = await seedMovie();
	await legacy("POST", "/me/watch-state/bulk", { mediaFileIds: [fileId], watched: true });
	await legacy("POST", "/me/watchlist", { metadataId: MOVIE_ID });

	const watchlist = await (await legacy("GET", `/me/watchlist/statuses?ids=${MOVIE_ID}`)).json();
	const watched = await (await legacy("GET", `/me/watch-statuses?ids=${MOVIE_ID}`)).json();

	expect(watchlist).toEqual({ statuses: [{ metadataId: MOVIE_ID, inWatchlist: true }] });
	expect(watched.statuses).toEqual([expect.objectContaining({ metadataId: MOVIE_ID, status: "watched" })]);
});

test("a subtitle delay set through the 1.6 media-file route is read back and reset to zero", async () => {
	const fileId = await seedMovie();

	const set = await (await legacy("PUT", `/me/media-files/${fileId}/subtitle-delay`, { delayMs: 250 })).json();
	const read = await (await legacy("GET", `/me/media-files/${fileId}/subtitle-delay`)).json();
	const reset = await (await legacy("DELETE", `/me/media-files/${fileId}/subtitle-delay`)).json();

	expect([set, read, reset]).toEqual([
		{ mediaFileId: fileId, subtitleDelayMs: 250, audioLanguage: null, subtitleLanguage: null },
		{ mediaFileId: fileId, subtitleDelayMs: 250, audioLanguage: null, subtitleLanguage: null },
		{ mediaFileId: fileId, subtitleDelayMs: 0, audioLanguage: null, subtitleLanguage: null },
	]);
});

test("the 1.6 global search groups the 1.7 hits by kind", async () => {
	await seedMovie();

	const body = await (await legacy("GET", "/metadata/search/global?q=Movie&limit=6")).json();

	expect(body).toEqual({ titles: [{ id: MOVIE_ID, title: "Movie", type: "movie" }], people: [], collections: [], genres: [] });
});

test("the 1.6 details view answers the title aggregate with its actions and a deprecation flag", async () => {
	await seedMovie();

	const response = await legacy("GET", `/metadata/${MOVIE_ID}/details-view`);
	const body = await response.json();

	expect(response.status).toBe(200);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(body.metadata.id).toBe(MOVIE_ID);
	expect(body.seasons).toEqual([]);
	expect(body.userState.inWatchlist).toBe(false);
	expect(body.userState.isWatched).toBe(false);
	expect(body.actions.play).toEqual({ allowed: true });
});

test("the 1.6 details view refuses an unknown include name", async () => {
	await seedMovie();

	const response = await legacy("GET", `/metadata/${MOVIE_ID}/details-view?include=secrets`);

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_include" });
});

const SHAPE_MOVIE_BODY = {
	metadata: {
		id: "shape-movie",
		stableKey: "movie:shape",
		primaryProviderId: null,
		title: "Shape",
		sortTitle: null,
		titleKey: "shape",
		sortTitleKey: "shape",
		numberingMode: null,
		originalTitle: null,
		overview: null,
		tagline: null,
		contentRating: null,
		type: "movie",
		status: null,
		releaseDate: "2020-01-01",
		originCountry: null,
		budget: null,
		revenue: null,
		popularity: 0,
		matchScore: null,
		hasMissingTranslation: false,
		hasPoster: false,
		ratingValue: null,
		latestMediaCreatedAt: null,
		runtimeSeconds: null,
		castOrder: 9999,
		createdAt: "2025-01-02T03:04:05.000Z",
		updatedAt: "2025-01-02T03:04:05.000Z",
		collections: [],
		companies: [],
		genres: [],
		keywords: [],
		cast: [],
		crew: [],
		images: [],
		rating: { avgScore: 0, scores: [] },
		providers: [],
		lockedFields: [],
		newContent: null,
	},
	mediaFiles: [
		{
			id: "shape-file",
			libraryId: "lib-shape",
			metadataId: "shape-movie",
			movieId: "shape-movie-row",
			episodeId: null,
			filePath: "/movies/shape.mkv",
			fileName: "shape.mkv",
			formatName: null,
			duration: null,
			size: null,
			sourceMtimeMs: null,
			bitRate: null,
			source: null,
			edition: null,
			qualityTag: null,
			isDefault: false,
			isEnabled: true,
			createdAt: "2025-01-02T03:04:05.000Z",
			updatedAt: "2025-01-02T03:04:05.000Z",
		},
	],
	seasons: [],
	userState: {
		rating: null,
		isWatched: false,
		progress: {
			status: "unwatched",
			progress: null,
			fileProgress: {},
			completedEpisodes: 0,
			totalEpisodes: 0,
			episodes: {},
		},
		inWatchlist: false,
	},
	smartPlay: { type: "new", mediaFileId: "shape-file", seriesTitle: "Shape", year: 2020 },
	specialsCount: 0,
	actions: {
		play: { allowed: true },
		download: { allowed: true },
		edit: { allowed: false, reason: "permission.denied" },
		delete: { allowed: false, reason: "permission.denied" },
		refresh: { allowed: false, reason: "permission.denied" },
		identify: { allowed: false, reason: "permission.denied" },
		manage: { allowed: false, reason: "permission.denied" },
	},
};

test("the 1.6 details view keeps its frozen wire shape for a movie", async () => {
	const timestamp = new Date("2025-01-02T03:04:05.000Z");
	await insertLibraries(client(), { id: "lib-shape", name: "Shape", type: "movies" });
	await insertMetadata(client(), {
		id: "shape-movie",
		stableKey: "movie:shape",
		title: "Shape",
		type: "movie",
		releaseDate: "2020-01-01",
		createdAt: timestamp,
		updatedAt: timestamp,
	});
	await client().insert(schema.movies).values({ id: "shape-movie-row", stableKey: "movie:shape", metadataId: "shape-movie" });
	await insertMediaFiles(client(), {
		id: "shape-file",
		libraryId: "lib-shape",
		metadataId: "shape-movie",
		movieId: "shape-movie-row",
		fileName: "shape.mkv",
		filePath: "/movies/shape.mkv",
		createdAt: timestamp,
		updatedAt: timestamp,
	});

	const response = await legacy("GET", "/metadata/shape-movie/details-view");
	const body = await response.json();

	expect(response.status).toBe(200);
	expect(body).toEqual(SHAPE_MOVIE_BODY);
	expect(Value.Check(Api16DetailsViewResponseSchema, body)).toBe(true);
	expect(Object.keys(body)).toEqual(["metadata", "mediaFiles", "seasons", "userState", "smartPlay", "specialsCount", "actions"]);
	expect(Object.keys(body.userState)).toEqual(["rating", "isWatched", "progress", "inWatchlist"]);
});

test("the 1.6 details view reports first use by route, not by title id, so two titles report at most the one route line", async () => {
	const reported = stubMethod(logger, "info", () => undefined);
	stubs.push(reported);

	const first = await legacy("GET", "/metadata/report-first-title/details-view");
	const second = await legacy("GET", "/metadata/report-second-title/details-view");
	const routes = reported.calls.flatMap(([message, meta]) =>
		message === "A 1.6 API route was used" && isRecord(meta) && typeof meta.route === "string" ? [meta.route] : [],
	);

	expect([first.status, second.status]).toEqual([404, 404]);
	expect(routes.filter((route) => route.includes("report-first-title") || route.includes("report-second-title"))).toEqual([]);
	expect(routes.every((route) => route === "GET /v1/metadata/:metadataId/details-view")).toBe(true);
});

test("the 1.6 details view still validates every section after earlier section requests in the same process", async () => {
	await seedMovie();

	const similar = await legacy("GET", `/metadata/${MOVIE_ID}/details-view?include=similar`);
	const userState = await legacy("GET", `/metadata/${MOVIE_ID}/details-view?include=userState`);
	const unknown = await legacy("GET", `/metadata/${MOVIE_ID}/details-view?include=bogus`);

	expect([similar.status, userState.status, unknown.status]).toEqual([200, 200, 400]);
	expect(await unknown.json()).toMatchObject({ code: "validation.invalid_include" });
});

/** One movie (optionally with one file) for the details-view action rows below; returns the file id when seeded. */
async function seedLegacyMovie(
	id: string,
	file?: { id: string; isEnabled?: boolean },
	contentRating?: string,
): Promise<string | undefined> {
	await insertLibraries(client(), { id: `lib-${id}`, name: `Lib ${id}`, type: "movies" });
	await insertMetadata(client(), {
		id,
		stableKey: `movie:${id}`,
		title: `Title ${id}`,
		type: "movie",
		releaseDate: "2020-01-01",
		...(contentRating === undefined ? {} : { contentRating }),
	});
	await client()
		.insert(schema.movies)
		.values({ id: `${id}-row`, stableKey: `movie:${id}`, metadataId: id });
	if (file === undefined) return undefined;
	const [inserted] = await insertMediaFiles(client(), {
		id: file.id,
		libraryId: `lib-${id}`,
		metadataId: id,
		movieId: `${id}-row`,
		fileName: `${file.id}.mkv`,
		filePath: `/movies/${file.id}.mkv`,
		isEnabled: file.isEnabled ?? true,
	});

	return inserted?.id;
}

const DENIED_MANAGEMENT_ACTIONS = {
	edit: { allowed: false, reason: "permission.denied" },
	delete: { allowed: false, reason: "permission.denied" },
	refresh: { allowed: false, reason: "permission.denied" },
	identify: { allowed: false, reason: "permission.denied" },
	manage: { allowed: false, reason: "permission.denied" },
};
const PLAYABLE_USER_ACTIONS = { play: { allowed: true }, download: { allowed: true }, ...DENIED_MANAGEMENT_ACTIONS };
const ALL_ALLOWED_ACTIONS = {
	play: { allowed: true },
	download: { allowed: true },
	edit: { allowed: true },
	delete: { allowed: true },
	refresh: { allowed: true },
	identify: { allowed: true },
	manage: { allowed: true },
};
const NO_FILES_USER_ACTIONS = {
	play: { allowed: false, reason: "play.no_files" },
	download: { allowed: false, reason: "download.no_files" },
	...DENIED_MANAGEMENT_ACTIONS,
};
const UNAVAILABLE_USER_ACTIONS = {
	play: { allowed: false, reason: "play.unavailable" },
	download: { allowed: false, reason: "download.unavailable" },
	...DENIED_MANAGEMENT_ACTIONS,
};
const PROFILE_REQUIRED_USER_ACTIONS = {
	play: { allowed: false, reason: "play.profile_required" },
	download: { allowed: false, reason: "download.profile_required" },
	...DENIED_MANAGEMENT_ACTIONS,
};

/** The title route's not-found envelope as the legacy answer carries it, for one title id. */
function legacyTitleNotFoundBody(id: string) {
	return {
		type: "https://reelvault.org/problems/entity.not_found",
		title: "Not Found",
		status: 404,
		detail: "The requested resource was not found.",
		instance: `/v1/metadata/${id}`,
		statusCode: 404,
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: id },
	};
}

test("the 1.6 details view answers no-files as play and download refusals for a title without files", async () => {
	await seedLegacyMovie("legacy-nofiles");

	const response = await legacy("GET", "/metadata/legacy-nofiles/details-view");
	const body = await response.json();

	expect(response.status).toBe(200);
	expect(body.actions).toEqual(NO_FILES_USER_ACTIONS);
});

test("the 1.6 details view answers unavailable for a title whose only file is disabled", async () => {
	await seedLegacyMovie("legacy-disabled", { id: "legacy-disabled-file", isEnabled: false });

	const response = await legacy("GET", "/metadata/legacy-disabled/details-view");
	const body = await response.json();

	expect(response.status).toBe(200);
	expect(body.actions).toEqual(UNAVAILABLE_USER_ACTIONS);
});

test("the 1.6 details view keeps playable actions when only the similar section is asked for", async () => {
	await seedLegacyMovie("legacy-similar", { id: "legacy-similar-file" });

	const response = await legacy("GET", "/metadata/legacy-similar/details-view?include=similar");
	const body = await response.json();

	expect(response.status).toBe(200);
	expect(body.actions).toEqual(PLAYABLE_USER_ACTIONS);
});

test("the 1.6 details view keeps playable actions for a watched, watchlisted title", async () => {
	const fileId = await seedLegacyMovie("legacy-watched", { id: "legacy-watched-file" });
	if (fileId === undefined) throw new Error("Expected the seeded media file id");
	await legacy("POST", "/me/watch-state/bulk", { mediaFileIds: [fileId], watched: true });
	await legacy("POST", "/me/watchlist", { metadataId: "legacy-watched" });

	const response = await legacy("GET", "/metadata/legacy-watched/details-view");
	const body = await response.json();

	expect(response.status).toBe(200);
	expect(body.actions).toEqual(PLAYABLE_USER_ACTIONS);
	expect(body.userState.inWatchlist).toBe(true);
	expect(body.userState.isWatched).toBe(true);
});

test("the 1.6 details view answers a series with its seasons and playable actions", async () => {
	await insertLibraries(client(), { id: "lib-legacy-series", name: "Series Lib", type: "tv_shows" });
	await insertMetadata(client(), {
		id: "legacy-series",
		stableKey: "tv:legacy-series",
		title: "Legacy Series",
		type: "tv_show",
		releaseDate: "2021-01-01",
	});
	await insertSeasons(client(), {
		id: "legacy-season-1",
		stableKey: "legacy-series-s1",
		metadataId: "legacy-series",
		seasonNumber: 1,
		name: "Season 1",
	});
	await insertEpisodes(client(), {
		id: "legacy-episode-1",
		stableKey: "legacy-series-s1e1",
		seasonId: "legacy-season-1",
		episodeNumber: 1,
		title: "Pilot",
	});
	await insertMediaFiles(client(), {
		id: "legacy-episode-file",
		libraryId: "lib-legacy-series",
		metadataId: "legacy-series",
		episodeId: "legacy-episode-1",
		fileName: "e1.mkv",
		filePath: "/tv/e1.mkv",
	});

	const response = await legacy("GET", "/metadata/legacy-series/details-view");
	const body = await response.json();

	expect(response.status).toBe(200);
	expect(body.seasons).toHaveLength(1);
	expect(body.seasons[0].episodes).toHaveLength(1);
	expect(body.actions).toEqual(PLAYABLE_USER_ACTIONS);
});

test("the 1.6 details view answers every action allowed for an administrator", async () => {
	await insertUsers(client(), {
		id: "admin-details",
		name: "Admin Details",
		email: "admin-details@example.com",
		emailVerified: true,
		role: "admin",
	});
	await insertProfiles(client(), { id: "profile-admin-details", userId: "admin-details", name: "Admin Details" });
	for (const stub of stubs.splice(0)) stub.restore();
	stubs.push(stubSignedInSession("admin-details", "admin"));
	await seedLegacyMovie("legacy-admin-title", { id: "legacy-admin-file" });

	const response = await legacy(
		"GET",
		"/metadata/legacy-admin-title/details-view",
		undefined,
		"better-auth.session_token=admin-details-test; current_profile_id=profile-admin-details",
	);
	const body = await response.json();

	expect(response.status).toBe(200);
	expect(body.actions).toEqual(ALL_ALLOWED_ACTIONS);
});

test("the 1.6 details view answers download disabled when server downloads are switched off", async () => {
	await seedLegacyMovie("legacy-nodl", { id: "legacy-nodl-file" });
	stubs.push(stubMethod(serverCapabilitiesService, "get", () => ({ trickplay: false, downloads: false, cast: false, discovery: false })));

	const response = await legacy("GET", "/metadata/legacy-nodl/details-view");
	const body = await response.json();

	expect(response.status).toBe(200);
	expect(body.actions.play).toEqual({ allowed: true });
	expect(body.actions.download).toEqual({ allowed: false, reason: "download.disabled" });
});

test("the 1.6 details view answers profile-required actions without a profile on an open account", async () => {
	await insertUsers(client(), { id: "open-details", name: "Open Details", email: "open-details@example.com", emailVerified: true });
	await insertProfiles(client(), { id: "profile-open-details", userId: "open-details", name: "Open Details" });
	for (const stub of stubs.splice(0)) stub.restore();
	stubs.push(stubSignedInSession("open-details"));
	await seedLegacyMovie("legacy-open-title", { id: "legacy-open-file" });

	const response = await legacy(
		"GET",
		"/metadata/legacy-open-title/details-view",
		undefined,
		"better-auth.session_token=open-details-test",
	);
	const body = await response.json();

	expect(response.status).toBe(200);
	expect(body.actions).toEqual(PROFILE_REQUIRED_USER_ACTIONS);
});

test("the 1.6 details view refuses a profile-less caller on a gated account with profile required", async () => {
	await seedMovie();

	const response = await legacy("GET", `/metadata/${MOVIE_ID}/details-view`, undefined, "better-auth.session_token=gated-details-test");
	const body = await response.json();

	expect(response.status).toBe(401);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(body).toEqual({
		type: "https://reelvault.org/problems/auth.profile_required",
		title: "Unauthorized",
		status: 401,
		detail: "Authentication is required.",
		instance: `/v1/metadata/${MOVIE_ID}`,
		statusCode: 401,
		code: "auth.profile_required",
	});
});

test("the 1.6 details view answers a missing title with the title route not-found envelope", async () => {
	const response = await legacy("GET", "/metadata/legacy-missing/details-view");
	const body = await response.json();

	expect(response.status).toBe(404);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(body).toEqual(legacyTitleNotFoundBody("legacy-missing"));
});

test("the 1.6 details view hides a title above the profile ceiling as not found", async () => {
	await insertProfilePolicies(client(), {
		id: "policy-legacy-kids",
		name: "Legacy Kids",
		rules: { "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "content.includeUnrated": false },
	});
	await insertProfiles(client(), { id: "profile-legacy-kids", userId: "user-1", name: "Legacy Kids", policyId: "policy-legacy-kids" });
	await seedLegacyMovie("legacy-restricted", { id: "legacy-restricted-file" }, "R");

	const response = await legacy(
		"GET",
		"/metadata/legacy-restricted/details-view",
		undefined,
		"better-auth.session_token=legacy-kids-test; current_profile_id=profile-legacy-kids",
	);
	const body = await response.json();

	expect(response.status).toBe(404);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(body).toEqual(legacyTitleNotFoundBody("legacy-restricted"));
});

test("the 1.6 details view answers a signed-in caller from the resolved verdict without dispatching /me, so a /me-only failure does not short-circuit it", async () => {
	await seedMovie();
	stubs.push(
		stubMethod(authService, "getMe", () => {
			throw new Error("getMe unavailable");
		}),
	);

	const response = await legacy("GET", `/metadata/${MOVIE_ID}/details-view`);
	const body = await response.json();

	expect(response.status).toBe(200);
	expect(body.actions).toEqual(PLAYABLE_USER_ACTIONS);
	expect(body.userState.inWatchlist).toBe(false);
	expect(body.userState.isWatched).toBe(false);
});

test("the 1.6 details view refuses an anonymous caller with the /me unauthorized envelope", async () => {
	await seedMovie();

	const response = await legacy("GET", `/metadata/${MOVIE_ID}/details-view`, undefined, null);
	const body = await response.json();

	expect(response.status).toBe(401);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(body).toEqual({
		type: "https://reelvault.org/problems/auth.session_invalid",
		title: "Unauthorized",
		status: 401,
		detail: "Authentication is required.",
		instance: "/v1/me",
		statusCode: 401,
		code: "auth.session_invalid",
	});
});

test("the 1.6 details view answers an API-key caller with its owner's profile actions", async () => {
	await seedMovie();
	stubs.push(
		stubMethod(apiKeysService, "authenticate", async () => ({
			id: "key-details",
			scope: "full",
			expiresAt: null,
			user: {
				id: "user-1",
				name: "Viewer",
				email: "viewer@example.com",
				emailVerified: true,
				image: null,
				role: "user",
				banned: false,
				banReason: null,
				banExpires: null,
				twoFactorEnabled: false,
				sessionLifetimeSeconds: null,
				sessionIdleSeconds: null,
				createdAt: new Date("2026-01-01T00:00:00.000Z"),
				updatedAt: new Date("2026-01-01T00:00:00.000Z"),
			},
		})),
	);

	const response = await app.handle(
		new Request(`http://localhost/v1/metadata/${MOVIE_ID}/details-view`, {
			method: "GET",
			headers: { "x-api-key": "rv_details", cookie: "current_profile_id=profile-1" },
		}),
	);
	const body = await response.json();

	expect(response.status).toBe(200);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(body.actions).toEqual(PLAYABLE_USER_ACTIONS);
	expect(body.userState.inWatchlist).toBe(false);
});

test("the 1.6 details view refuses a PIN-locked admin profile selected without an unlock as profile required", async () => {
	await insertUsers(client(), {
		id: "admin-pin-details",
		name: "Pin Admin",
		email: "admin-pin-details@example.com",
		emailVerified: true,
		role: "admin",
	});
	await insertProfiles(client(), { id: "profile-admin-pin-details", userId: "admin-pin-details", name: "Pin Admin", pin: "hashed-pin" });
	for (const stub of stubs.splice(0)) stub.restore();
	stubs.push(stubSignedInSession("admin-pin-details", "admin"));
	await seedMovie();

	const response = await legacy(
		"GET",
		`/metadata/${MOVIE_ID}/details-view`,
		undefined,
		"better-auth.session_token=pin-admin-details-test; current_profile_id=profile-admin-pin-details",
	);
	const body = await response.json();

	expect(response.status).toBe(401);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(body).toEqual({
		type: "https://reelvault.org/problems/auth.profile_required",
		title: "Unauthorized",
		status: 401,
		detail: "Authentication is required.",
		instance: `/v1/metadata/${MOVIE_ID}`,
		statusCode: 401,
		code: "auth.profile_required",
	});
});

test("the 1.6 details view answers a policy-allowed title for a restricted profile", async () => {
	await insertProfilePolicies(client(), {
		id: "policy-legacy-kids-allowed",
		name: "Legacy Kids Allowed",
		rules: { "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "content.includeUnrated": false },
	});
	await insertProfiles(client(), {
		id: "profile-legacy-kids-allowed",
		userId: "user-1",
		name: "Legacy Kids Allowed",
		policyId: "policy-legacy-kids-allowed",
	});
	await seedLegacyMovie("legacy-allowed", { id: "legacy-allowed-file" }, "G");

	const response = await legacy(
		"GET",
		"/metadata/legacy-allowed/details-view",
		undefined,
		"better-auth.session_token=legacy-kids-allowed-test; current_profile_id=profile-legacy-kids-allowed",
	);
	const body = await response.json();

	expect(response.status).toBe(200);
	expect(body.actions).toEqual(PLAYABLE_USER_ACTIONS);
});

test("a legacy admin route refuses a caller without the admin role, as its 1.7 route does", async () => {
	const response = await legacy("GET", "/admin/stats");

	expect(response.status).toBe(403);
});

test("a legacy admin route answers an administrator from the 1.7 route it moved to", async () => {
	await insertUsers(client(), { id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" });
	await insertProfiles(client(), { id: "profile-admin", userId: "admin-1", name: "Admin" });
	for (const stub of stubs.splice(0)) stub.restore();
	stubs.push(stubSignedInSession("admin-1", "admin"));
	// A session token of its own: the session resolver caches by token, and user-1 already used "test".
	const cookie = "better-auth.session_token=admin-test; current_profile_id=profile-admin";

	const stats = await legacy("GET", "/admin/stats", undefined, cookie);
	const facets = await legacy("GET", "/admin/audit/options", undefined, cookie);

	expect([stats.status, facets.status]).toEqual([200, 200]);
});

test("the 1.6 dashboard view composes the 1.7 resources into its six sections", async () => {
	await insertUsers(client(), { id: "admin-2", name: "Admin Two", email: "admin2@example.com", emailVerified: true, role: "admin" });
	await insertProfiles(client(), { id: "profile-admin-2", userId: "admin-2", name: "Admin Two" });
	for (const stub of stubs.splice(0)) stub.restore();
	stubs.push(stubSignedInSession("admin-2", "admin"));
	const cookie = "better-auth.session_token=admin-dash; current_profile_id=profile-admin-2";

	const response = await legacy("GET", "/admin/dashboard-view", undefined, cookie);
	const body = await response.json();

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted()).toEqual(["audit", "libraries", "logs", "operations", "stats", "update"]);
	expect(Array.isArray(body.libraries)).toBe(true);
});

test("deleting a log file by query keeps the 1.6 { success } answer and reports a missing file as 1.7 does", async () => {
	await insertUsers(client(), { id: "admin-3", name: "Admin Three", email: "admin3@example.com", emailVerified: true, role: "admin" });
	await insertProfiles(client(), { id: "profile-admin-3", userId: "admin-3", name: "Admin Three" });
	for (const stub of stubs.splice(0)) stub.restore();
	stubs.push(stubSignedInSession("admin-3", "admin"));
	const cookie = "better-auth.session_token=admin-logs; current_profile_id=profile-admin-3";

	const response = await legacy("DELETE", "/admin/logs?fileId=missing.log", undefined, cookie);

	expect(response.status).toBe(404);
});

test("a plugin route called on the 1.6 path reaches the plugin mount of 1.7 and is answered by it", async () => {
	const current = await legacy("GET", "/ext/no-such-plugin/status?x=1");
	const old = await legacy("GET", "/plugins/no-such-plugin/status?x=1");

	expect(old.status).toBe(current.status);
	expect(await old.json()).toEqual(await current.json());
	expect(old.headers.get("deprecation")).toBe("true");
});

test("the 1.6 list of the caller's playback sessions answers from the 1.7 resource", async () => {
	const response = await legacy("GET", "/playback-sessions/mine");

	expect(response.status).toBe(200);
	expect(Array.isArray((await response.json()).data)).toBe(true);
});

test("a 1.6 playback command answers from the 1.7 session commands route with the same body", async () => {
	stubs.push(stubMethod(sessionLifecycleService, "getSessionAccess", () => ({ mediaFileId: "media-file-1", profileId: "profile-1" })));

	const response = await legacy("POST", "/events/playback-sessions/session-1/command", { type: "seek", relative: -10 });

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ delivered: false, command: "seek", relative: -10 });
});

/** Replaces the signed-in viewer with an administrator; a session token of its own, because the resolver caches by token. */
async function signInLegacyAdmin(userId: string, profileId: string, token: string): Promise<string> {
	await insertUsers(client(), { id: userId, name: "Admin", email: `${userId}@example.com`, emailVerified: true, role: "admin" });
	await insertProfiles(client(), { id: profileId, userId, name: "Admin" });
	for (const stub of stubs.splice(0)) stub.restore();
	stubs.push(stubSignedInSession(userId, "admin"));

	return `better-auth.session_token=${token}; current_profile_id=${profileId}`;
}

/** A signed-in administrator whose account is blocked; the session resolver treats the session as anonymous. */
function stubBlockedAdminSession(userId: string): MethodStub {
	const signedInAt = new Date(Date.now() - 60_000);

	return stubMethod(auth.api, "getSession", async () => ({
		user: {
			id: userId,
			name: "Admin",
			email: `${userId}@example.com`,
			emailVerified: true,
			image: null,
			createdAt: signedInAt,
			updatedAt: signedInAt,
			role: "admin",
			twoFactorEnabled: false,
			banned: true,
			banExpires: null,
		},
		session: {
			id: `${userId}-session`,
			userId,
			expiresAt: new Date("2099-01-02T03:04:05.000Z"),
			createdAt: signedInAt,
			updatedAt: signedInAt,
		},
	}));
}

/** Admin stats are the body the legacy guard used to read and discard; answering must never need them. */
function stubAdminStatsMustNotBeRead(): MethodStub {
	return stubMethod(adminService, "statsWithFreshness", () => {
		throw new Error("legacy admin refresh must not read admin stats");
	});
}

test("the 1.6 scan-progress route answers the running scan as { data } from the 1.7 list include", async () => {
	const cookie = await signInLegacyAdmin("admin-scan", "profile-admin-scan", "admin-scan-test");
	await insertLibraries(client(), { id: "lib-compat-scan", name: "Compat scan", type: "movies" });
	await insertWorkerOperations(client(), {
		id: "compat-scan-running",
		type: "library-scanning",
		referenceType: "library",
		referenceId: "lib-compat-scan",
		status: "running",
		progressPercent: 40,
		scanPhase: "enqueueing",
		totalFiles: 10,
		analyzedFiles: 10,
		changedFiles: 4,
		skippedFiles: 6,
		failedFiles: 0,
		createdAt: new Date(1_000_000),
	});

	const response = await legacy("GET", "/libraries/scan-progress", undefined, cookie);

	expect(response.status).toBe(200);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(await response.json()).toEqual({
		data: [
			{
				libraryId: "lib-compat-scan",
				status: "running",
				progressPercent: 40,
				phase: "enqueueing",
				totalFiles: 10,
				analyzedFiles: 10,
				changedFiles: 4,
				skippedFiles: 6,
				failedFiles: 0,
			},
		],
	});
});

test("the 1.6 health route answers each library's path health as { data } from the 1.7 list include", async () => {
	const cookie = await signInLegacyAdmin("admin-health", "profile-admin-health", "admin-health-test");
	await insertLibraries(client(), { id: "lib-compat-health", name: "Compat health", type: "movies" });
	await insertLibraryPaths(client(), {
		id: "path-compat-health",
		libraryId: "lib-compat-health",
		stableKey: "lib-compat-health:root",
		path: "/nonexistent/rv-compat-health/movies",
	});

	const response = await legacy("GET", "/libraries/health", undefined, cookie);

	expect(response.status).toBe(200);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(await response.json()).toEqual({
		data: [
			{
				libraryId: "lib-compat-health",
				lastScanAt: null,
				paths: [
					{
						pathId: "path-compat-health",
						path: "/nonexistent/rv-compat-health/movies",
						exists: false,
						isDirectory: false,
						watchStatus: "watching",
					},
				],
			},
		],
	});
});

test("a 1.6 viewer never receives library filesystem paths from list, detail or health", async () => {
	const root = "/nonexistent/rv-compat-private/movies";
	await insertLibraries(client(), { id: "lib-compat-private", name: "Compat private", type: "movies" });
	await insertLibraryPaths(client(), {
		id: "path-compat-private",
		libraryId: "lib-compat-private",
		stableKey: "lib-compat-private:root",
		path: root,
	});

	const listed = await legacy("GET", "/libraries?include=paths");
	const detail = await legacy("GET", "/libraries/lib-compat-private?include=paths&siblings=true");
	const health = await legacy("GET", "/libraries/health");

	expect(listed.status).toBe(200);
	expect(detail.status).toBe(200);
	expect(health.status).toBe(200);
	expect(JSON.stringify(await listed.json())).not.toContain(root);
	expect(JSON.stringify(await detail.json())).not.toContain(root);
	expect(await health.json()).toEqual({ data: [] });
});

test("the 1.6 scan-progress and health routes refuse a caller without a session", async () => {
	const scanProgress = await legacy("GET", "/libraries/scan-progress", undefined, null);
	const health = await legacy("GET", "/libraries/health", undefined, null);

	expect([scanProgress.status, health.status]).toEqual([401, 401]);
});

/** The seeded movie linked to a provider whose details carry no artwork to download. */
async function seedProviderMovie(): Promise<void> {
	await seedMovie();
	await insertProviders(client(), { id: "provider-tmdb", stableKey: "tmdb", name: "tmdb", entityType: "movie", externalId: "42" });
	await insertMetadataProviders(client(), { metadataId: MOVIE_ID, providerId: "provider-tmdb" });
	stubs.push(
		stubMethod(providerService, "fetchDetailsByProvider", () => ({
			posterPath: null,
			backdropPath: null,
			logoPath: null,
			seasons: [],
		})),
	);
}

test("the 1.6 admin refresh-metadata queues the title and answers the queued operation with a deprecation flag", async () => {
	const cookie = await signInLegacyAdmin("admin-refresh", "profile-admin-refresh", "admin-refresh-test");
	await seedMovie();
	workerService.registry.register(metadataRefreshWorker);
	try {
		const response = await legacy("POST", "/admin/refresh-metadata", { metadataId: MOVIE_ID }, cookie);
		const operations = await client().select({ id: schema.workerOperations.id }).from(schema.workerOperations);

		expect(response.status).toBe(202);
		expect(response.headers.get("deprecation")).toBe("true");
		expect(await response.json()).toEqual({ success: true, operationId: operations[0]?.id, status: "pending" });
	} finally {
		workerService.registry.unregister(metadataRefreshWorker.id);
	}
});

test("the 1.6 media-files refresh queues a full media refresh through the bulk-refresh route", async () => {
	const cookie = await signInLegacyAdmin("admin-media-refresh", "profile-admin-media-refresh", "admin-media-refresh-test");
	workerService.registry.register(mediaFilesRefreshAllWorker);
	try {
		const response = await legacy("POST", "/media-files/refresh", undefined, cookie);
		const operations = await client().select({ id: schema.workerOperations.id }).from(schema.workerOperations);

		expect(response.status).toBe(202);
		expect(response.headers.get("deprecation")).toBe("true");
		expect(await response.json()).toEqual({ success: true, operationId: operations[0]?.id, status: "pending" });
	} finally {
		workerService.registry.unregister(mediaFilesRefreshAllWorker.id);
	}
});

test("the 1.6 refresh-images route refreshes the artwork synchronously and answers { success }", async () => {
	const cookie = await signInLegacyAdmin("admin-images", "profile-admin-images", "admin-images-test");
	await seedProviderMovie();

	const response = await legacy("POST", `/metadata/${MOVIE_ID}/refresh-images`, {}, cookie);

	expect(response.status).toBe(200);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(await response.json()).toEqual({ success: true });
});

test("the 1.6 bulk-refresh-images route refreshes the artwork synchronously and reports each title", async () => {
	const cookie = await signInLegacyAdmin("admin-bulk-images", "profile-admin-bulk-images", "admin-bulk-images-test");
	await seedProviderMovie();

	const response = await legacy("POST", "/metadata/bulk-refresh-images", { ids: [MOVIE_ID] }, cookie);

	expect(response.status).toBe(200);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(await response.json()).toEqual({ results: [{ id: MOVIE_ID, ok: true }] });
});

test("the 1.6 refresh-images route answers an administrator without reading admin stats", async () => {
	const cookie = await signInLegacyAdmin("admin-images-peek", "profile-admin-images-peek", "admin-images-peek-test");
	stubs.push(stubAdminStatsMustNotBeRead());
	await seedProviderMovie();

	const response = await legacy("POST", `/metadata/${MOVIE_ID}/refresh-images`, {}, cookie);

	expect(response.status).toBe(200);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(await response.json()).toEqual({ success: true });
});

test("the 1.6 bulk-refresh-images route answers an administrator without reading admin stats", async () => {
	const cookie = await signInLegacyAdmin("admin-bulk-peek", "profile-admin-bulk-peek", "admin-bulk-peek-test");
	stubs.push(stubAdminStatsMustNotBeRead());
	await seedProviderMovie();

	const response = await legacy("POST", "/metadata/bulk-refresh-images", { ids: [MOVIE_ID] }, cookie);

	expect(response.status).toBe(200);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(await response.json()).toEqual({ results: [{ id: MOVIE_ID, ok: true }] });
});

test("the 1.6 refresh-images route answers an administrator with no selected profile without reading admin stats", async () => {
	await insertUsers(client(), {
		id: "admin-noprofile-peek",
		name: "Admin",
		email: "admin-noprofile-peek@example.com",
		emailVerified: true,
		role: "admin",
	});
	for (const stub of stubs.splice(0)) stub.restore();
	stubs.push(stubSignedInSession("admin-noprofile-peek", "admin"), stubAdminStatsMustNotBeRead());
	await seedProviderMovie();

	const response = await legacy("POST", `/metadata/${MOVIE_ID}/refresh-images`, {}, "better-auth.session_token=admin-noprofile-peek-test");

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ success: true });
});

test("the 1.6 refresh-images route refuses an administrator whose PIN profile resolves to no profile without reading admin stats", async () => {
	await insertUsers(client(), {
		id: "admin-pin-peek",
		name: "Admin",
		email: "admin-pin-peek@example.com",
		emailVerified: true,
		role: "admin",
	});
	await insertProfiles(client(), { id: "profile-admin-pin-peek", userId: "admin-pin-peek", name: "Admin", pin: "hashed-pin" });
	for (const stub of stubs.splice(0)) stub.restore();
	stubs.push(stubSignedInSession("admin-pin-peek", "admin"), stubAdminStatsMustNotBeRead());
	await seedProviderMovie();

	const response = await legacy(
		"POST",
		`/metadata/${MOVIE_ID}/refresh-images`,
		{},
		"better-auth.session_token=admin-pin-peek-test; current_profile_id=profile-admin-pin-peek",
	);

	expect(response.status).toBe(403);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(await response.json()).toEqual({
		type: "https://reelvault.org/problems/auth.profile_locked",
		title: "Forbidden",
		status: 403,
		detail: "You do not have permission to perform this request.",
		instance: "/v1/admin/system",
		statusCode: 403,
		code: "auth.profile_locked",
	});
});

test("the 1.6 refresh-images route refuses a viewer with the admin system refusal envelope", async () => {
	await seedProviderMovie();

	const response = await legacy("POST", `/metadata/${MOVIE_ID}/refresh-images`, {});

	expect(response.status).toBe(403);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(await response.json()).toEqual({
		type: "https://reelvault.org/problems/auth.admin_required",
		title: "Forbidden",
		status: 403,
		detail: "You do not have permission to perform this request.",
		instance: "/v1/admin/system",
		statusCode: 403,
		code: "auth.admin_required",
	});
});

test("the 1.6 admin refresh-metadata route refuses a viewer with the admin system refusal envelope", async () => {
	const response = await legacy("POST", "/admin/refresh-metadata", { metadataId: MOVIE_ID });

	expect(response.status).toBe(403);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(await response.json()).toEqual({
		type: "https://reelvault.org/problems/auth.admin_required",
		title: "Forbidden",
		status: 403,
		detail: "You do not have permission to perform this request.",
		instance: "/v1/admin/system",
		statusCode: 403,
		code: "auth.admin_required",
	});
});

test("the 1.6 refresh-images route refuses an anonymous caller with the admin system refusal envelope", async () => {
	await seedProviderMovie();

	const response = await legacy("POST", `/metadata/${MOVIE_ID}/refresh-images`, {}, null);

	expect(response.status).toBe(401);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(await response.json()).toEqual({
		type: "https://reelvault.org/problems/auth.session_invalid",
		title: "Unauthorized",
		status: 401,
		detail: "Authentication is required.",
		instance: "/v1/admin/system",
		statusCode: 401,
		code: "auth.session_invalid",
	});
});

test("the 1.6 refresh-images route refuses a read-only API key before the refresh runs", async () => {
	await seedProviderMovie();
	stubs.push(
		stubMethod(apiKeysService, "authenticate", async () => ({
			id: "key-readonly-refresh",
			scope: "read_only",
			expiresAt: null,
			user: {
				id: "admin-key-refresh",
				name: "Admin",
				email: "admin-key-refresh@example.com",
				emailVerified: true,
				image: null,
				role: "admin",
				banned: false,
				banReason: null,
				banExpires: null,
				twoFactorEnabled: false,
				sessionLifetimeSeconds: null,
				sessionIdleSeconds: null,
				createdAt: new Date("2026-01-01T00:00:00.000Z"),
				updatedAt: new Date("2026-01-01T00:00:00.000Z"),
			},
		})),
	);

	const response = await app.handle(
		new Request(`http://localhost/v1/metadata/${MOVIE_ID}/refresh-images`, {
			method: "POST",
			headers: { "x-api-key": "rv_readonly_refresh", "content-type": "application/json", "content-length": "2" },
			body: "{}",
		}),
	);

	expect(response.status).toBe(403);
	expect(response.headers.get("deprecation")).toBeNull();
	expect(await response.json()).toEqual({
		type: "https://reelvault.org/problems/api_key.read_only",
		title: "Forbidden",
		status: 403,
		detail: "You do not have permission to perform this request.",
		instance: `/v1/metadata/${MOVIE_ID}/refresh-images`,
		statusCode: 403,
		code: "api_key.read_only",
	});
});

test("the 1.6 refresh-images route refuses a blocked administrator with the admin system refusal envelope", async () => {
	await insertUsers(client(), {
		id: "admin-blocked-refresh",
		name: "Admin",
		email: "admin-blocked-refresh@example.com",
		emailVerified: true,
		role: "admin",
		banned: true,
	});
	await insertProfiles(client(), { id: "profile-admin-blocked-refresh", userId: "admin-blocked-refresh", name: "Admin" });
	for (const stub of stubs.splice(0)) stub.restore();
	stubs.push(stubBlockedAdminSession("admin-blocked-refresh"));
	await seedProviderMovie();

	const response = await legacy(
		"POST",
		`/metadata/${MOVIE_ID}/refresh-images`,
		{},
		"better-auth.session_token=admin-blocked-refresh-test; current_profile_id=profile-admin-blocked-refresh",
	);

	expect(response.status).toBe(401);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(await response.json()).toEqual({
		type: "https://reelvault.org/problems/auth.session_invalid",
		title: "Unauthorized",
		status: 401,
		detail: "Authentication is required.",
		instance: "/v1/admin/system",
		statusCode: 401,
		code: "auth.session_invalid",
	});
});

test("the 1.6 refresh-images route refuses an administrator acting from a switch-locked profile with the admin system refusal envelope", async () => {
	await insertProfilePolicies(client(), { id: "policy-lock-refresh", name: "Locked", rules: { "profiles.lockSwitching": true } });
	await insertUsers(client(), {
		id: "admin-locked-refresh",
		name: "Admin",
		email: "admin-locked-refresh@example.com",
		emailVerified: true,
		role: "admin",
	});
	await insertProfiles(client(), {
		id: "profile-admin-locked-refresh",
		userId: "admin-locked-refresh",
		name: "Admin",
		policyId: "policy-lock-refresh",
	});
	for (const stub of stubs.splice(0)) stub.restore();
	stubs.push(stubSignedInSession("admin-locked-refresh", "admin"));
	await seedProviderMovie();

	const response = await legacy(
		"POST",
		`/metadata/${MOVIE_ID}/refresh-images`,
		{},
		"better-auth.session_token=admin-locked-refresh-test; current_profile_id=profile-admin-locked-refresh",
	);

	expect(response.status).toBe(403);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(await response.json()).toEqual({
		type: "https://reelvault.org/problems/auth.admin_profile_restricted",
		title: "Forbidden",
		status: 403,
		detail: "You do not have permission to perform this request.",
		instance: "/v1/admin/system",
		statusCode: 403,
		code: "auth.admin_profile_restricted",
	});
});

test("the 1.6 admin refresh-metadata route queues the title for an administrator without reading admin stats", async () => {
	const cookie = await signInLegacyAdmin("admin-refresh-peek", "profile-admin-refresh-peek", "admin-refresh-peek-test");
	stubs.push(stubAdminStatsMustNotBeRead());
	await seedMovie();
	workerService.registry.register(metadataRefreshWorker);
	try {
		const response = await legacy("POST", "/admin/refresh-metadata", { metadataId: MOVIE_ID }, cookie);
		const operations = await client().select({ id: schema.workerOperations.id }).from(schema.workerOperations);

		expect(response.status).toBe(202);
		expect(response.headers.get("deprecation")).toBe("true");
		expect(await response.json()).toEqual({ success: true, operationId: operations[0]?.id, status: "pending" });
	} finally {
		workerService.registry.unregister(metadataRefreshWorker.id);
	}
});

test("the 1.6 artwork routes answer from the image candidates read and the artwork PUT", async () => {
	await seedMovie();

	const options = await legacy("GET", `/metadata/${MOVIE_ID}/images/options`);
	const select = await legacy("POST", `/metadata/${MOVIE_ID}/images/select`, {
		providerId: "tmdb",
		type: "logo",
		url: "https://image.example/logo.png",
	});

	expect(options.status).toBe(200);
	expect(await options.json()).toEqual([]);
	// The viewer session reaches the admin-only PUT through the rewrite: 403, not an unrouted 404.
	expect(select.status).toBe(403);
});

test("the 1.6 provider link answers from /metadata/:id/provider-links", async () => {
	// A viewer session reaches the admin-only target through the rewrite: 403, not an unrouted 404.
	const response = await legacy("POST", "/metadata/movie-1/providers", { providerId: "tmdb", externalId: "1" });

	expect(response.status).toBe(403);
});

test("the 1.6 provider subtitle download reaches the merged subtitles write", async () => {
	const cookie = await signInLegacyAdmin("admin-subtitles", "profile-admin-subtitles", "admin-subtitles-test");

	const response = await legacy(
		"POST",
		"/subtitles/providers/no-such-provider/download",
		{ mediaFileId: "mf-1", subtitleId: "sub-9" },
		cookie,
	);

	expect(response.status).toBe(404);
	expect(await response.json()).toMatchObject({ code: "plugin.subtitle.provider_not_found" });
});

test("the 1.6 merge preview answers from the top-level merge route", async () => {
	const cookie = await signInLegacyAdmin("admin-merge", "profile-admin-merge", "admin-merge-test");
	await seedMovie();
	await insertMetadata(client(), {
		id: "movie-dup",
		stableKey: "movie-dup",
		title: "Movie (duplicate)",
		type: "movie",
		releaseDate: "2020-01-01",
	});
	await client().insert(schema.movies).values({ id: "movie-dup-row", stableKey: "movie-dup", metadataId: "movie-dup" });
	await insertMediaFiles(client(), {
		libraryId: "lib-1",
		metadataId: "movie-dup",
		movieId: "movie-dup-row",
		fileName: "dup.mkv",
		filePath: "/movies/dup.mkv",
	});

	const response = await legacy("POST", `/admin/metadata/${MOVIE_ID}/merge/preview`, { sourceIds: ["movie-dup"] }, cookie);

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ dryRun: true, targetId: MOVIE_ID, sourceIds: ["movie-dup"] });
});

test("the 1.6 split preview answers from the top-level split route", async () => {
	const cookie = await signInLegacyAdmin("admin-split", "profile-admin-split", "admin-split-test");
	await seedMovie();
	await insertLibraries(client(), { id: "lib-2", name: "Films 2", type: "movies" });
	await insertMediaFiles(client(), {
		libraryId: "lib-2",
		metadataId: MOVIE_ID,
		movieId: "movie-row-1",
		fileName: "movie-2.mkv",
		filePath: "/movies2/movie.mkv",
	});

	const response = await legacy("POST", `/admin/metadata/${MOVIE_ID}/split/preview`, { mode: "library" }, cookie);

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ dryRun: true, metadataId: MOVIE_ID, mode: "library", counts: { groupsFound: 2 } });
});

test("the 1.6 collection write answers from the top-level collections route", async () => {
	const cookie = await signInLegacyAdmin("admin-collection", "profile-admin-collection", "admin-collection-test");
	await insertCollections(client(), { id: "collection-compat", stableKey: "collection-compat", name: "Shelf" });

	const response = await legacy("PATCH", "/admin/collections/collection-compat", { name: "Renamed" }, cookie);

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ id: "collection-compat", name: "Renamed" });
});

test("the 1.6 stream preferences answer from the media-file preferences", async () => {
	const mediaFileId = await seedMovie();

	const response = await legacy("GET", `/me/stream-prefs/${mediaFileId}`, undefined);

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ mediaFileId, audioLanguage: null, subtitleLanguage: null });
});

test("the 1.6 admin profile-policy family answers from the top-level profile-policies routes", async () => {
	const cookie = await signInLegacyAdmin("admin-policies", "profile-admin-policies", "admin-policies-test");

	const rules = await legacy("GET", "/admin/profile-policies/rules", undefined, cookie);
	const refused = await legacy("POST", "/admin/profile-policies", { name: "Typo", rules: { "playback.blok": true } }, cookie);

	expect(rules.status).toBe(200);
	expect(Array.isArray(await rules.json())).toBe(true);
	expect(refused.status).toBe(400);
	expect(await refused.json()).toMatchObject({ code: "profile_policy.rule_unknown" });
});

test("the 1.6 trickplay generate answers from the media-file path", async () => {
	const cookie = await signInLegacyAdmin("admin-trickplay", "profile-admin-trickplay", "admin-trickplay-test");
	stubs.push(stubMethod(trickplayAdminService, "enqueueGeneration", async () => ({ operationId: "op-legacy" })));

	const response = await legacy("POST", "/admin/trickplay/generate/m-1", undefined, cookie);

	expect(response.status).toBe(202);
	expect(await response.json()).toMatchObject({ operationId: "op-legacy" });
});

test("the 1.6 backup upload reaches the merged backups route as multipart", async () => {
	const cookie = await signInLegacyAdmin("admin-upload", "profile-admin-upload", "admin-upload-test");
	const form = new FormData();
	form.set("file", new File(["sqlite"], "server.sqlite"));
	const encoded = new Request("http://localhost/", { method: "POST", body: form });
	const payload = await encoded.arrayBuffer();

	const response = await app.handle(
		new Request("http://localhost/v1/admin/database/backups/upload", {
			method: "POST",
			headers: {
				cookie,
				origin: "http://localhost",
				"content-type": encoded.headers.get("content-type") ?? "",
				"content-length": String(payload.byteLength),
			},
			body: payload,
		}),
	);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "database.backup_upload_disabled" });
});

test("the 1.6 provider reads answer from the top-level providers route", async () => {
	const cookie = await signInLegacyAdmin("admin-reads", "profile-admin-reads", "admin-reads-test");

	const configurations = await legacy("GET", "/providers/configurations", undefined, cookie);
	const admin = await legacy("GET", "/admin/providers", undefined, cookie);

	expect(configurations.status).toBe(200);
	expect(admin.status).toBe(200);
	expect(Array.isArray(await configurations.json())).toBe(true);
	expect(Array.isArray(await admin.json())).toBe(true);
});

test("the 1.6 provider writes answer from the top-level providers routes", async () => {
	const cookie = await signInLegacyAdmin("admin-providers", "profile-admin-providers", "admin-providers-test");

	const order = await legacy("PUT", "/admin/providers/order", { providerIds: ["no-such-provider"] }, cookie);
	const update = await legacy("PATCH", "/admin/providers/no-such-provider", { enabled: false }, cookie);

	expect(order.status).toBe(400);
	expect(await order.json()).toMatchObject({ code: "metadata.providers_unknown" });
	expect(update.status).toBe(404);
	expect(await update.json()).toMatchObject({ code: "metadata.provider_not_found" });
});

test("the 1.6 marker list answers from the top-level markers route", async () => {
	const cookie = await signInLegacyAdmin("admin-markers", "profile-admin-markers", "admin-markers-test");

	const response = await legacy("GET", "/media-files/markers", undefined, cookie);
	const body = (await response.json()) as { data: unknown[] };

	expect(response.status).toBe(200);
	expect(body.data).toEqual([]);
});

test("the 1.6 person refresh-image route refreshes the artwork through the refresh body", async () => {
	const cookie = await signInLegacyAdmin("admin-person", "profile-admin-person", "admin-person-test");
	await insertPeople(client(), { id: "p-1", stableKey: "person:ann", name: "Ann" });

	const response = await legacy("POST", "/people/p-1/refresh-image", undefined, cookie);
	const body = (await response.json()) as { id: string; name: string };

	expect(response.status).toBe(200);
	expect(body.id).toBe("p-1");
	expect(body.name).toBe("Ann");
});

test("the 1.6 announcement create answers from the 1.7 PUT upsert with the same body and a deprecation flag", async () => {
	const cookie = await signInLegacyAdmin("admin-announce", "profile-admin-announce", "admin-announce-test");

	const response = await legacy(
		"POST",
		"/admin/announcement",
		{ title: "Maintenance", message: "Back at 10", link: "https://reelvault.org/status", level: "warning", active: true },
		cookie,
	);

	expect(response.status).toBe(200);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(await response.json()).toMatchObject({
		id: "announcement",
		title: "Maintenance",
		message: "Back at 10",
		link: "https://reelvault.org/status",
		level: "warning",
		active: true,
	});
});
