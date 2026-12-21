import { afterEach, beforeEach, expect, test } from "bun:test";

import { eq } from "drizzle-orm";
import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { metadataService } from "@/services/catalog/metadata/metadata.service";
import { pluginAccessBus } from "@/system/extensions/plugin.access";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile } from "../../../../../tests/helpers/media.fixture";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import {
	insertMetadata,
	insertPlaybackProgress,
	insertWatchedHistory,
	selectPlaybackProgress,
} from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";

const { meRoutes } = await import("./me.routes");
const { meRatingsRoutes } = await import("./me-ratings.routes");
const { mePreferenceResourceRoutes } = await import("./me-preferences.resources.routes");
const app = new Elysia().use(domainErrorsMiddleware).use(meRoutes).use(meRatingsRoutes).use(mePreferenceResourceRoutes);
const { client } = useTestDatabase();

const authHeaders = (profileId: string) => ({ authorization: "Bearer test", "x-profile-id": profileId });
const postRating = (body: { metadataId: string } & Record<string, unknown>, profileId = "profile-1") =>
	app.handle(
		new Request(`http://localhost/me/ratings/${body.metadataId}`, {
			method: "PUT",
			headers: { ...authHeaders(profileId), "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
	);

const patchContinueWatchingState = (metadataId: string, body: Record<string, unknown>, profileId = "profile-1") =>
	app.handle(
		new Request(`http://localhost/me/continue-watching/${metadataId}`, {
			method: "PATCH",
			headers: { ...authHeaders(profileId), "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
	);

const stubs: MethodStub[] = [];
const unregisterPolicies: Array<() => void> = [];

beforeEach(async () => {
	// Each test gets a fresh database, so cached bodies from an earlier test must not be served.
	invalidateResponseBodies();
	// The auth hot path caches profile rows process-wide; a fresh per-test database must not read a copy another test left behind.
	profilesRepository.invalidateCached("profile-1");
	profilesRepository.invalidateCached("profile-2");
	await client().insert(schema.users).values({ id: "user-1", name: "User", email: "user@example.com", emailVerified: true });
	await client()
		.insert(schema.profiles)
		.values([
			{ id: "profile-1", userId: "user-1", name: "Ada" },
			{ id: "profile-2", userId: "user-1", name: "Bob" },
		]);
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	for (const unregister of unregisterPolicies.splice(0)) unregister();
	profilesRepository.invalidateCached("profile-1");
	profilesRepository.invalidateCached("profile-2");
});

test("GET /me answers before a profile is selected", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await app.handle(new Request("http://localhost/me/", { headers: { authorization: "Bearer test" } }));

	expect(response.status).toBe(200);
	const body = (await response.json()) as { user: { id: string }; profile: unknown };
	expect(body.user.id).toBe("user-1");
	expect(body.profile).toBeNull();
});

test("profile-scoped routes still require an active profile", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await app.handle(new Request("http://localhost/me/continue-watching", { headers: { authorization: "Bearer test" } }));

	expect(response.status).toBe(401);
	expect(await response.json()).toMatchObject({ code: "auth.profile_required" });
});

test("a watched-history cursor rejects a page beyond the first", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const headers = { authorization: "Bearer test", "x-profile-id": "profile-1" };
	const cursor = "eyJjcmVhdGVkQXQiOjE3MzU2ODk2MDAwMDAsImlkIjoiaCJ9";

	const conflict = await app.handle(new Request(`http://localhost/me/watched-history?cursor=${cursor}&page=3`, { headers }));
	const firstPage = await app.handle(new Request(`http://localhost/me/watched-history?cursor=${cursor}&page=1`, { headers }));

	expect(conflict.status).toBe(400);
	expect(await conflict.json()).toMatchObject({ code: "validation.pagination_mode_conflict" });
	expect(firstPage.status).toBe(200);
});

test("GET /me/watched-history answers only the core keys by default and adds the asked metadata or backdrop fragment", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const fileId = await insertMovieMediaFile(client(), "/media/history.mkv", "meta-history");
	await client()
		.insert(schema.images)
		.values({ id: "img-backdrop", stableKey: "img-backdrop", localPath: "/img/backdrop.jpg", contentType: "image/jpeg" });
	await client().insert(schema.metadataImages).values({ metadataId: "meta-history", imageId: "img-backdrop", imageType: "backdrop" });
	await insertWatchedHistory(client(), {
		id: "history-1",
		profileId: "profile-1",
		mediaFileId: fileId,
		durationWatched: 600,
		isFullWatch: true,
		watchedAt: new Date("2026-01-02T00:00:00.000Z"),
	});
	const headers = { authorization: "Bearer test", "x-profile-id": "profile-1" };
	const read = async (query: string) => {
		const response = await app.handle(new Request(`http://localhost/me/watched-history${query}`, { headers }));
		const body = (await response.json()) as {
			data: Array<Record<string, unknown> & { metadata?: { id: string; title: string }; backdrop?: { id: string } }>;
		};

		return { status: response.status, row: body.data[0] };
	};

	const plain = await read("");
	const withMetadata = await read("?include=metadata");
	const withBackdrop = await read("?include=backdrop");

	expect({
		status: plain.status,
		rowId: plain.row?.id,
		plainKeys: Object.keys(plain.row ?? {}).toSorted(),
		metadataKeys: Object.keys(withMetadata.row ?? {}).toSorted(),
		metadataId: withMetadata.row?.metadata?.id,
		metadataTitle: withMetadata.row?.metadata?.title,
		backdropKeys: Object.keys(withBackdrop.row ?? {}).toSorted(),
		backdropId: withBackdrop.row?.backdrop?.id,
	}).toEqual({
		status: 200,
		rowId: "history-1",
		plainKeys: ["createdAt", "durationWatched", "id", "isFullWatch", "mediaFileId", "profileId", "updatedAt", "watchedAt"],
		metadataKeys: ["createdAt", "durationWatched", "id", "isFullWatch", "mediaFileId", "metadata", "profileId", "updatedAt", "watchedAt"],
		metadataId: "meta-history",
		metadataTitle: "meta-history",
		backdropKeys: ["backdrop", "createdAt", "durationWatched", "id", "isFullWatch", "mediaFileId", "profileId", "updatedAt", "watchedAt"],
		backdropId: "img-backdrop",
	});
});

test("GET /me/watched-history answers the episode, season and backdrop fragments only when included", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const fileId = await insertMovieMediaFile(client(), "/media/fragments.mkv", "meta-fragments");
	await client()
		.insert(schema.images)
		.values({ id: "img-fragments", stableKey: "img-fragments", localPath: "/img/fragments.jpg", contentType: "image/jpeg" });
	await client().insert(schema.metadataImages).values({ metadataId: "meta-fragments", imageId: "img-fragments", imageType: "backdrop" });
	await insertWatchedHistory(client(), {
		id: "history-fragments",
		profileId: "profile-1",
		mediaFileId: fileId,
		durationWatched: 600,
		isFullWatch: true,
		watchedAt: new Date("2026-01-02T00:00:00.000Z"),
	});
	const headers = { authorization: "Bearer test", "x-profile-id": "profile-1" };
	const read = async (query: string) => {
		const response = await app.handle(new Request(`http://localhost/me/watched-history${query}`, { headers }));
		const body = (await response.json()) as {
			data: Array<
				Record<string, unknown> & { episode?: unknown; season?: unknown; backdrop?: { id: string } | null; metadata?: { title: string } }
			>;
		};

		return { status: response.status, row: body.data[0] };
	};

	const withEpisode = await read("?include=episode");
	const withSeason = await read("?include=season");
	const withAll = await read("?include=metadata,episode,season,backdrop");
	const projected = await read("?include=metadata&fields=id,metadata.title");

	const fragment = (row: Record<string, unknown> | undefined, key: string) => (row && key in row ? row[key] : "absent");
	expect({
		status: withAll.status,
		episodeKeys: Object.keys(withEpisode.row ?? {}).toSorted(),
		episode: fragment(withEpisode.row, "episode"),
		seasonKeys: Object.keys(withSeason.row ?? {}).toSorted(),
		season: fragment(withSeason.row, "season"),
		allKeys: Object.keys(withAll.row ?? {}).toSorted(),
		allEpisode: fragment(withAll.row, "episode"),
		allSeason: fragment(withAll.row, "season"),
		allBackdropId: withAll.row?.backdrop?.id,
		projected: projected.row,
	}).toEqual({
		status: 200,
		episodeKeys: ["createdAt", "durationWatched", "episode", "id", "isFullWatch", "mediaFileId", "profileId", "updatedAt", "watchedAt"],
		episode: null,
		seasonKeys: ["createdAt", "durationWatched", "id", "isFullWatch", "mediaFileId", "profileId", "season", "updatedAt", "watchedAt"],
		season: null,
		allKeys: [
			"backdrop",
			"createdAt",
			"durationWatched",
			"episode",
			"id",
			"isFullWatch",
			"mediaFileId",
			"metadata",
			"profileId",
			"season",
			"updatedAt",
			"watchedAt",
		],
		allEpisode: null,
		allSeason: null,
		allBackdropId: "img-fragments",
		projected: { id: "history-fragments", metadata: { title: "meta-fragments" } },
	});
});

test("GET /me/watched-history refuses an unknown include name with validation.invalid_include", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await app.handle(
		new Request("http://localhost/me/watched-history?include=bogus", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_include" });
});

test("media-file preferences are refused for a media file the stream-access policy denies", async () => {
	stubs.push(stubSignedInSession("user-1"));
	unregisterPolicies.push(
		pluginAccessBus.register("test-plugin", {
			id: "region-block",
			beforeAccess: () => ({ allowed: false, code: "stream.region_blocked", message: "Not available in your region" }),
		}),
	);

	const response = await app.handle(
		new Request("http://localhost/me/media-files/media-file-1/preferences", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "stream.plugin_denied" });
});

test("continue watching refuses a limit outside the 1–50 bounds and accepts them", async () => {
	stubs.push(stubSignedInSession("user-1"));

	for (const query of ["?limit=0", "?limit=51"]) {
		const response = await app.handle(
			new Request(`http://localhost/me/continue-watching${query}`, {
				headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
			}),
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ code: "validation.invalid_request" });
	}
	for (const query of ["?limit=1", "?limit=50"]) {
		const response = await app.handle(
			new Request(`http://localhost/me/continue-watching${query}`, {
				headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
			}),
		);

		expect(response.status).toBe(200);
	}
});

test("continue watching refuses an unknown sort key or direction", async () => {
	stubs.push(stubSignedInSession("user-1"));

	for (const query of ["?sortBy=bogus", "?sortOrder=sideways"]) {
		const response = await app.handle(
			new Request(`http://localhost/me/continue-watching${query}`, {
				headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
			}),
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ code: "validation.invalid_request" });
	}
});

test("pin and unpin change only the active profile's continue watching response", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const fileId = await insertMovieMediaFile(client(), "/media/pinned.mp4", "meta-pinned");
	for (const profileId of ["profile-1", "profile-2"]) {
		await insertPlaybackProgress(client(), {
			profileId,
			mediaFileId: fileId,
			position: 400,
			duration: 1000,
			completed: false,
			audioStreamIndex: null,
			subtitleId: null,
		});
	}
	const headers = { authorization: "Bearer test", "x-profile-id": "profile-1" };
	const read = async (profileId: string) => {
		const response = await app.handle(
			new Request("http://localhost/me/continue-watching", { headers: { ...headers, "x-profile-id": profileId } }),
		);

		expect(response.status).toBe(200);
		const body = (await response.json()) as { data: Array<{ metadata: { id: string }; pinned: boolean }> };
		expect(body.data).toHaveLength(1);

		return body.data[0];
	};

	const pinned = await app.handle(new Request("http://localhost/me/continue-watching/meta-pinned/pin", { method: "PUT", headers }));
	expect(pinned.status).toBe(204);
	expect(await read("profile-1")).toMatchObject({ metadata: { id: "meta-pinned" }, pinned: true });
	expect(await read("profile-2")).toMatchObject({ metadata: { id: "meta-pinned" }, pinned: false });

	const unpinned = await app.handle(new Request("http://localhost/me/continue-watching/meta-pinned/pin", { method: "DELETE", headers }));
	expect(unpinned.status).toBe(204);
	expect(await read("profile-1")).toMatchObject({ metadata: { id: "meta-pinned" }, pinned: false });
});

test("PATCH /me/continue-watching/:metadataId with dismissed true hides the title and keeps its resume position", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const fileId = await insertMovieMediaFile(client(), "/media/patch-dismiss.mp4", "meta-patch-dismiss");
	await insertPlaybackProgress(client(), {
		profileId: "profile-1",
		mediaFileId: fileId,
		position: 400,
		duration: 1000,
		completed: false,
		audioStreamIndex: null,
		subtitleId: null,
		updatedAt: new Date("2020-01-02T00:00:00Z"),
	});
	const headers = authHeaders("profile-1");

	const response = await patchContinueWatchingState("meta-patch-dismiss", { dismissed: true });

	const visible = await app.handle(new Request("http://localhost/me/continue-watching", { headers }));
	const visibleBody = (await visible.json()) as { data: unknown[] };
	const paused = await app.handle(new Request("http://localhost/me/continue-watching?includeDismissed=true", { headers }));
	const pausedBody = (await paused.json()) as { data: Array<{ metadata: { id: string }; position: number; dismissedAt?: string }> };
	const [row] = await selectPlaybackProgress(client());

	expect({
		status: response.status,
		visibleCount: visibleBody.data.length,
		pausedCount: pausedBody.data.length,
		pausedId: pausedBody.data[0]?.metadata.id,
		pausedPosition: pausedBody.data[0]?.position,
		pausedStamp: pausedBody.data[0]?.dismissedAt,
		storedStamp: row?.dismissedAt?.toISOString(),
		storedPosition: row?.position,
	}).toEqual({
		status: 204,
		visibleCount: 0,
		pausedCount: 1,
		pausedId: "meta-patch-dismiss",
		pausedPosition: 400,
		pausedStamp: row?.dismissedAt?.toISOString(),
		storedStamp: row?.dismissedAt?.toISOString(),
		storedPosition: 400,
	});
});

test("PATCH /me/continue-watching/:metadataId with dismissed false restores a paused title to the active list", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const fileId = await insertMovieMediaFile(client(), "/media/patch-restore.mp4", "meta-patch-restore");
	await insertPlaybackProgress(client(), {
		profileId: "profile-1",
		mediaFileId: fileId,
		position: 400,
		duration: 1000,
		completed: false,
		audioStreamIndex: null,
		subtitleId: null,
		updatedAt: new Date("2026-01-02T00:00:00Z"),
		dismissedAt: new Date("2026-01-03T04:05:06Z"),
	});

	const response = await patchContinueWatchingState("meta-patch-restore", { dismissed: false });

	const visible = await app.handle(new Request("http://localhost/me/continue-watching", { headers: authHeaders("profile-1") }));
	const visibleBody = (await visible.json()) as { data: Array<{ metadata: { id: string } }> };
	const [row] = await selectPlaybackProgress(client());

	expect({
		status: response.status,
		visibleCount: visibleBody.data.length,
		visibleId: visibleBody.data[0]?.metadata.id,
		storedStamp: row?.dismissedAt,
	}).toEqual({ status: 204, visibleCount: 1, visibleId: "meta-patch-restore", storedStamp: null });
});

test("PATCH /me/continue-watching/:metadataId with pinned true pins the title and pinned false unpins it", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const fileId = await insertMovieMediaFile(client(), "/media/patch-pin.mp4", "meta-patch-pin");
	await insertPlaybackProgress(client(), {
		profileId: "profile-1",
		mediaFileId: fileId,
		position: 400,
		duration: 1000,
		completed: false,
		audioStreamIndex: null,
		subtitleId: null,
	});
	const readPinned = async () => {
		const response = await app.handle(new Request("http://localhost/me/continue-watching", { headers: authHeaders("profile-1") }));
		const body = (await response.json()) as { data: Array<{ pinned: boolean }> };

		return body.data[0]?.pinned;
	};

	const pinned = await patchContinueWatchingState("meta-patch-pin", { pinned: true });
	const pinnedFlag = await readPinned();
	const unpinned = await patchContinueWatchingState("meta-patch-pin", { pinned: false });
	const unpinnedFlag = await readPinned();

	expect({ pinStatus: pinned.status, pinnedFlag, unpinStatus: unpinned.status, unpinnedFlag }).toEqual({
		pinStatus: 204,
		pinnedFlag: true,
		unpinStatus: 204,
		unpinnedFlag: false,
	});
});

test("PATCH /me/continue-watching/:metadataId refuses an empty body and changes nothing", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const fileId = await insertMovieMediaFile(client(), "/media/patch-empty.mp4", "meta-patch-empty");
	await insertPlaybackProgress(client(), {
		profileId: "profile-1",
		mediaFileId: fileId,
		position: 400,
		duration: 1000,
		completed: false,
		audioStreamIndex: null,
		subtitleId: null,
	});

	const response = await patchContinueWatchingState("meta-patch-empty", {});
	const body = (await response.json()) as { code: string };
	const [row] = await selectPlaybackProgress(client());

	expect({ status: response.status, code: body.code, storedStamp: row?.dismissedAt }).toEqual({
		status: 400,
		code: "validation.invalid_request",
		storedStamp: null,
	});
});

test("PATCH /me/continue-watching/:metadataId answers 404 for a title that does not exist", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await patchContinueWatchingState("meta-missing", { dismissed: true });

	expect({
		status: response.status,
		body: await response.json(),
		progressRows: await selectPlaybackProgress(client()),
	}).toEqual({
		status: 404,
		body: expect.objectContaining({
			status: 404,
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "meta-missing" },
		}),
		progressRows: [],
	});
});

test("PATCH /me/continue-watching/:metadataId with dismissed and pinned together hides the title pinned", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const fileId = await insertMovieMediaFile(client(), "/media/patch-combined.mp4", "meta-patch-combined");
	await insertPlaybackProgress(client(), {
		profileId: "profile-1",
		mediaFileId: fileId,
		position: 400,
		duration: 1000,
		completed: false,
		audioStreamIndex: null,
		subtitleId: null,
		updatedAt: new Date("2020-01-02T00:00:00Z"),
	});
	const headers = authHeaders("profile-1");

	const response = await patchContinueWatchingState("meta-patch-combined", { dismissed: true, pinned: true });

	const visible = await app.handle(new Request("http://localhost/me/continue-watching", { headers }));
	const visibleBody = (await visible.json()) as { data: unknown[] };
	const paused = await app.handle(new Request("http://localhost/me/continue-watching?includeDismissed=true", { headers }));
	const pausedBody = (await paused.json()) as { data: Array<{ metadata: { id: string }; pinned: boolean }> };

	expect({
		status: response.status,
		visibleCount: visibleBody.data.length,
		pausedCount: pausedBody.data.length,
		pausedId: pausedBody.data[0]?.metadata.id,
		pausedPinned: pausedBody.data[0]?.pinned,
	}).toEqual({
		status: 204,
		visibleCount: 0,
		pausedCount: 1,
		pausedId: "meta-patch-combined",
		pausedPinned: true,
	});
});

test("PATCH /me/continue-watching/:metadataId with dismissed and pinned false restores the title unpinned", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const fileId = await insertMovieMediaFile(client(), "/media/patch-restore-pin.mp4", "meta-patch-restore-pin");
	await insertPlaybackProgress(client(), {
		profileId: "profile-1",
		mediaFileId: fileId,
		position: 400,
		duration: 1000,
		completed: false,
		audioStreamIndex: null,
		subtitleId: null,
		updatedAt: new Date("2026-01-02T00:00:00Z"),
		dismissedAt: new Date("2026-01-03T04:05:06Z"),
	});
	const headers = authHeaders("profile-1");

	const pinned = await patchContinueWatchingState("meta-patch-restore-pin", { pinned: true });
	const response = await patchContinueWatchingState("meta-patch-restore-pin", { dismissed: false, pinned: false });

	const visible = await app.handle(new Request("http://localhost/me/continue-watching", { headers }));
	const visibleBody = (await visible.json()) as { data: Array<{ metadata: { id: string }; pinned: boolean }> };
	const paused = await app.handle(new Request("http://localhost/me/continue-watching?includeDismissed=true", { headers }));
	const pausedBody = (await paused.json()) as { data: Array<{ metadata: { id: string }; dismissedAt?: string }> };

	expect({
		pinStatus: pinned.status,
		status: response.status,
		visibleCount: visibleBody.data.length,
		visibleId: visibleBody.data[0]?.metadata.id,
		visiblePinned: visibleBody.data[0]?.pinned,
		pausedStamp: pausedBody.data[0]?.dismissedAt,
	}).toEqual({
		pinStatus: 204,
		status: 204,
		visibleCount: 1,
		visibleId: "meta-patch-restore-pin",
		visiblePinned: false,
		pausedStamp: undefined,
	});
});

test("PUT pin answers 404 for a title that does not exist while DELETE unpin answers 204 and stores nothing", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const headers = authHeaders("profile-1");

	const pinned = await app.handle(new Request("http://localhost/me/continue-watching/meta-missing/pin", { method: "PUT", headers }));
	const unpinned = await app.handle(new Request("http://localhost/me/continue-watching/meta-missing/pin", { method: "DELETE", headers }));
	const storedOverrides = await client().select().from(schema.profilePreferenceOverrides);

	expect({
		pinStatus: pinned.status,
		pinBody: await pinned.json(),
		unpinStatus: unpinned.status,
		storedOverrides,
	}).toEqual({
		pinStatus: 404,
		pinBody: expect.objectContaining({
			status: 404,
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "meta-missing" },
		}),
		unpinStatus: 204,
		storedOverrides: [],
	});
});

test("DELETE pin removes the stored pin of a title deleted from the catalog", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const headers = authHeaders("profile-1");
	await insertMetadata(client(), { id: "meta-gone", stableKey: "meta-gone", title: "Gone", type: "movie", releaseDate: "2020-01-01" });

	const pinned = await app.handle(new Request("http://localhost/me/continue-watching/meta-gone/pin", { method: "PUT", headers }));
	const storedPin = await client().select().from(schema.profilePreferenceOverrides);
	await client().delete(schema.metadata).where(eq(schema.metadata.id, "meta-gone"));
	const unpinned = await app.handle(new Request("http://localhost/me/continue-watching/meta-gone/pin", { method: "DELETE", headers }));
	const storedOverrides = await client().select().from(schema.profilePreferenceOverrides);

	expect({
		pinStatus: pinned.status,
		storedPin: storedPin.map(({ key, value }) => ({ key, value })),
		unpinStatus: unpinned.status,
		storedOverrides,
	}).toEqual({
		pinStatus: 204,
		storedPin: [{ key: "continueWatchingPins", value: '["meta-gone"]' }],
		unpinStatus: 204,
		storedOverrides: [],
	});
});

test("PATCH with only pinned false removes the stored pin of a title deleted from the catalog", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const headers = authHeaders("profile-1");
	await insertMetadata(client(), {
		id: "meta-patch-gone",
		stableKey: "meta-patch-gone",
		title: "Gone",
		type: "movie",
		releaseDate: "2020-01-01",
	});

	const pinned = await app.handle(new Request("http://localhost/me/continue-watching/meta-patch-gone/pin", { method: "PUT", headers }));
	await client().delete(schema.metadata).where(eq(schema.metadata.id, "meta-patch-gone"));
	const patched = await patchContinueWatchingState("meta-patch-gone", { pinned: false });
	const storedOverrides = await client().select().from(schema.profilePreferenceOverrides);

	expect({
		pinStatus: pinned.status,
		patchStatus: patched.status,
		storedOverrides,
	}).toEqual({
		pinStatus: 204,
		patchStatus: 204,
		storedOverrides: [],
	});
});

test("deleting a title from the catalog prunes its stored pin and keeps the other pins", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const headers = authHeaders("profile-1");
	await insertMetadata(client(), [
		{ id: "meta-pruned", stableKey: "meta-pruned", title: "Pruned", type: "movie", releaseDate: "2020-01-01" },
		{ id: "meta-keep", stableKey: "meta-keep", title: "Keep", type: "movie", releaseDate: "2020-01-01" },
	]);

	const prunedPin = await app.handle(new Request("http://localhost/me/continue-watching/meta-pruned/pin", { method: "PUT", headers }));
	const keptPin = await app.handle(new Request("http://localhost/me/continue-watching/meta-keep/pin", { method: "PUT", headers }));
	await metadataService.delete("meta-pruned");
	const storedOverrides = await client().select().from(schema.profilePreferenceOverrides);

	expect({
		prunedPinStatus: prunedPin.status,
		keptPinStatus: keptPin.status,
		storedOverrides: storedOverrides.map(({ key, value }) => ({ key, value })),
	}).toEqual({
		prunedPinStatus: 204,
		keptPinStatus: 204,
		storedOverrides: [{ key: "continueWatchingPins", value: '["meta-keep"]' }],
	});
});

test("DELETE /me/continue-watching/:metadataId answers 404 for a title that does not exist", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const headers = authHeaders("profile-1");

	const response = await app.handle(new Request("http://localhost/me/continue-watching/meta-missing", { method: "DELETE", headers }));

	expect({
		status: response.status,
		body: await response.json(),
		progressRows: await selectPlaybackProgress(client()),
	}).toEqual({
		status: 404,
		body: expect.objectContaining({
			status: 404,
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "meta-missing" },
		}),
		progressRows: [],
	});
});

test("continue watching lists a paused title with its stamp only when includeDismissed is set", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const headers = { authorization: "Bearer test", "x-profile-id": "profile-1" };
	const progress = {
		position: 400,
		duration: 1000,
		completed: false,
		audioStreamIndex: null,
		subtitleId: null,
	};
	const pausedFile = await insertMovieMediaFile(client(), "/media/paused.mp4", "meta-paused");
	await insertPlaybackProgress(client(), {
		...progress,
		profileId: "profile-1",
		mediaFileId: pausedFile,
		updatedAt: new Date("2026-01-02T00:00:00Z"),
		dismissedAt: new Date("2026-01-03T04:05:06Z"),
	});
	const activeFile = await insertMovieMediaFile(client(), "/media/active.mp4", "meta-active");
	await insertPlaybackProgress(client(), {
		...progress,
		profileId: "profile-1",
		mediaFileId: activeFile,
		updatedAt: new Date("2026-01-04T00:00:00Z"),
	});

	const read = async (query: string) => {
		const response = await app.handle(new Request(`http://localhost/me/continue-watching${query}`, { headers }));

		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			data: Array<{ metadata: { id: string }; pinned: boolean; dismissedAt?: string | null }>;
		};

		return body.data;
	};

	const visible = await read("");
	expect(visible).toHaveLength(1);
	expect(visible[0]).toMatchObject({ metadata: { id: "meta-active" }, pinned: false });
	expect(visible[0]).not.toHaveProperty("dismissedAt");

	const withPaused = await read("?includeDismissed=true");
	expect(withPaused.map((item) => item.metadata.id)).toEqual(["meta-active", "meta-paused"]);
	expect(withPaused[1]).toMatchObject({ pinned: false, dismissedAt: "2026-01-03T04:05:06.000Z" });
});

test("includeDismissed=false keeps the default continue watching set", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const fileId = await insertMovieMediaFile(client(), "/media/default.mp4", "meta-default");
	await insertPlaybackProgress(client(), {
		profileId: "profile-1",
		mediaFileId: fileId,
		position: 400,
		duration: 1000,
		completed: false,
		audioStreamIndex: null,
		subtitleId: null,
	});

	const response = await app.handle(
		new Request("http://localhost/me/continue-watching?includeDismissed=false", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: Array<{ metadata: { id: string }; pinned: boolean }> };
	expect(body.data).toHaveLength(1);
	expect(body.data[0]).toMatchObject({ metadata: { id: "meta-default" }, pinned: false });
});

test("GET /me/ratings lists the profile's 0-2 rating of a title", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertMovieMediaFile(client(), "/media/rated.mkv", "meta-rated");
	await client().insert(schema.userRatings).values({ profileId: "profile-1", metadataId: "meta-rated", rating: 2 });

	const response = await app.handle(
		new Request("http://localhost/me/ratings", { headers: { authorization: "Bearer test", "x-profile-id": "profile-1" } }),
	);

	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: Array<{ metadataId: string; rating: number }> };
	expect(body.data).toMatchObject([{ metadataId: "meta-rated", rating: 2 }]);
});

test("GET /me/ratings embeds the title card projected by fields only when include=metadata", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertMovieMediaFile(client(), "/media/rated-card.mkv", "meta-rated-card");
	await client()
		.insert(schema.userRatings)
		.values({ id: "rating-card-1", profileId: "profile-1", metadataId: "meta-rated-card", rating: 2 });
	const headers = { authorization: "Bearer test", "x-profile-id": "profile-1" };

	const plain = await app.handle(new Request("http://localhost/me/ratings?fields=id,title", { headers }));
	const plainBody = (await plain.json()) as { data: Array<Record<string, unknown>> };
	const withCard = await app.handle(new Request("http://localhost/me/ratings?include=metadata&fields=id,title", { headers }));
	const cardBody = (await withCard.json()) as { data: Array<{ id: string; metadata?: Record<string, unknown> }> };

	expect({
		status: withCard.status,
		plainKeys: Object.keys(plainBody.data[0] ?? {}).toSorted(),
		rowId: cardBody.data[0]?.id,
		rowKeys: Object.keys(cardBody.data[0] ?? {}).toSorted(),
		card: cardBody.data[0]?.metadata,
	}).toEqual({
		status: 200,
		plainKeys: ["id"],
		rowId: "rating-card-1",
		rowKeys: ["id", "metadata"],
		card: { id: "meta-rated-card", title: "meta-rated-card" },
	});
});

test("GET /me/playback-progress answers the title progress and no rating value for a rated title", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertMovieMediaFile(client(), "/media/rated-progress.mkv", "meta-rated-progress");
	await client().insert(schema.userRatings).values({ profileId: "profile-1", metadataId: "meta-rated-progress", rating: 1 });

	const response = await app.handle(
		new Request("http://localhost/me/playback-progress?metadataId=meta-rated-progress", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(200);
	const body = (await response.json()) as Record<string, unknown>;
	expect(body).toMatchObject({ status: "unwatched", progress: null, completedEpisodes: 0 });
	expect(body).not.toHaveProperty("ratingValue");
});

test("GET /me/playback-progress projects the requested progress keys and answers the core aggregate without fields", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertMovieMediaFile(client(), "/media/progress-fields.mkv", "meta-progress-fields");
	const headers = { authorization: "Bearer test", "x-profile-id": "profile-1" };

	const projected = await app.handle(
		new Request("http://localhost/me/playback-progress?metadataId=meta-progress-fields&fields=status,completedEpisodes", { headers }),
	);
	const full = await app.handle(new Request("http://localhost/me/playback-progress?metadataId=meta-progress-fields", { headers }));

	expect(projected.status).toBe(200);
	expect(await projected.json()).toEqual({ status: "unwatched", completedEpisodes: 0 });
	expect(full.status).toBe(200);
	expect(await full.json()).toEqual({
		status: "unwatched",
		progress: null,
		resumePositionSeconds: null,
		completedEpisodes: 0,
		totalEpisodes: 0,
	});
});

test("GET /me/playback-progress answers only the core keys by default and adds the asked fileProgress or episodes fragment", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const fileId = await insertMovieMediaFile(client(), "/media/progress-include.mkv", "meta-progress-include");
	await insertPlaybackProgress(client(), {
		profileId: "profile-1",
		mediaFileId: fileId,
		position: 400,
		duration: 1000,
		completed: false,
		audioStreamIndex: null,
		subtitleId: null,
	});
	const headers = { authorization: "Bearer test", "x-profile-id": "profile-1" };
	const read = async (query: string) => {
		const response = await app.handle(
			new Request(`http://localhost/me/playback-progress?metadataId=meta-progress-include${query}`, { headers }),
		);
		const body = (await response.json()) as {
			status: string;
			completedEpisodes: number;
			totalEpisodes: number;
			fileProgress?: Record<string, { status: string; progress: { position: number } | null }>;
			episodes?: Record<string, unknown>;
		};

		return { status: response.status, body, keys: Object.keys(body).toSorted() };
	};

	const plain = await read("");
	const withFiles = await read("&include=fileProgress");
	const withEpisodes = await read("&include=episodes");

	expect({
		status: plain.status,
		plainKeys: plain.keys,
		plainStatus: plain.body.status,
		plainCounts: [plain.body.completedEpisodes, plain.body.totalEpisodes],
		fileKeys: withFiles.keys,
		fileProgressOnlyKey: Object.keys(withFiles.body.fileProgress ?? {}),
		fileStatus: Object.values(withFiles.body.fileProgress ?? {})[0]?.status,
		filePosition: Object.values(withFiles.body.fileProgress ?? {})[0]?.progress?.position,
		fileCounts: [withFiles.body.completedEpisodes, withFiles.body.totalEpisodes],
		episodeKeys: withEpisodes.keys,
		episodes: withEpisodes.body.episodes,
		episodeCounts: [withEpisodes.body.completedEpisodes, withEpisodes.body.totalEpisodes],
	}).toEqual({
		status: 200,
		plainKeys: ["completedEpisodes", "progress", "resumePositionSeconds", "status", "totalEpisodes"],
		plainStatus: "in_progress",
		plainCounts: [0, 0],
		fileKeys: ["completedEpisodes", "fileProgress", "progress", "resumePositionSeconds", "status", "totalEpisodes"],
		fileProgressOnlyKey: [fileId],
		fileStatus: "in_progress",
		filePosition: 400,
		fileCounts: [0, 0],
		episodeKeys: ["completedEpisodes", "episodes", "progress", "resumePositionSeconds", "status", "totalEpisodes"],
		episodes: {},
		episodeCounts: [0, 0],
	});
});

test("GET /me/playback-progress answers no fileProgress for fields naming it without the include and the fragment with it", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const fileId = await insertMovieMediaFile(client(), "/media/progress-fields-include.mkv", "meta-progress-fields-include");
	await insertPlaybackProgress(client(), {
		profileId: "profile-1",
		mediaFileId: fileId,
		position: 400,
		duration: 1000,
		completed: false,
		audioStreamIndex: null,
		subtitleId: null,
		updatedAt: new Date("2026-01-02T00:00:00.000Z"),
	});
	const headers = { authorization: "Bearer test", "x-profile-id": "profile-1" };
	const read = async (query: string) => {
		const response = await app.handle(
			new Request(`http://localhost/me/playback-progress?metadataId=meta-progress-fields-include${query}`, { headers }),
		);

		return { status: response.status, body: (await response.json()) as unknown };
	};

	const fieldsOnly = await read("&fields=fileProgress");
	const fieldsStatus = await read("&fields=status,fileProgress");
	const fieldsIncluded = await read("&fields=fileProgress&include=fileProgress");

	expect(fieldsOnly.status).toBe(200);
	expect(fieldsOnly.body).toEqual({});
	expect(fieldsStatus.status).toBe(200);
	expect(fieldsStatus.body).toEqual({ status: "in_progress" });
	expect(fieldsIncluded.status).toBe(200);
	expect(fieldsIncluded.body).toEqual({
		fileProgress: {
			[fileId]: {
				status: "in_progress",
				progress: expect.objectContaining({
					mediaFileId: fileId,
					position: 400,
					duration: 1000,
					completed: false,
					updatedAt: "2026-01-02T00:00:00.000Z",
				}),
				resumePositionSeconds: 400,
			},
		},
	});
});

test("GET /me/playback-progress refuses an unknown include name with validation.invalid_include", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await app.handle(
		new Request("http://localhost/me/playback-progress?metadataId=meta-progress-include&include=bogus", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_include" });
});

test("PUT /me/ratings/:metadataId stores the loved bucket and returns it on the DTO", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertMovieMediaFile(client(), "/media/rated-exact.mkv", "meta-exact");

	const response = await postRating({ metadataId: "meta-exact", rating: 2 });

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ metadataId: "meta-exact", rating: 2 });
	expect(await client().select().from(schema.userRatings)).toMatchObject([{ profileId: "profile-1", metadataId: "meta-exact", rating: 2 }]);
});

test("PUT /me/ratings/:metadataId stores each bucket as sent", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertMovieMediaFile(client(), "/media/rated-bounds.mkv", "meta-bounds");

	for (const rating of [0, 1, 2]) {
		const response = await postRating({ metadataId: "meta-bounds", rating });
		const [row] = await client().select().from(schema.userRatings);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ rating });
		expect(row).toMatchObject({ rating });
	}
});

test("ratings written for one profile stay out of the other profile's list", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertMovieMediaFile(client(), "/media/rated-isolated.mkv", "meta-isolated");
	await postRating({ metadataId: "meta-isolated", rating: 2 }, "profile-1");

	const other = await postRating({ metadataId: "meta-isolated", rating: 0 }, "profile-2");
	expect(other.status).toBe(200);

	const rows = await client().select().from(schema.userRatings);
	expect(rows.find((row) => row.profileId === "profile-1")).toMatchObject({ rating: 2 });
	expect(rows.find((row) => row.profileId === "profile-2")).toMatchObject({ rating: 0 });

	const response = await app.handle(new Request("http://localhost/me/ratings", { headers: authHeaders("profile-2") }));
	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: Array<{ profileId: string; rating: number }> };
	expect(body.data).toMatchObject([{ profileId: "profile-2", rating: 0 }]);
});

test("PUT /me/ratings/:metadataId updates an existing rating and answers 200", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertMovieMediaFile(client(), "/media/rated-put.mkv", "meta-put");
	expect((await postRating({ metadataId: "meta-put", rating: 0 })).status).toBe(200);

	const response = await app.handle(
		new Request("http://localhost/me/ratings/meta-put", {
			method: "PUT",
			headers: { ...authHeaders("profile-1"), "content-type": "application/json" },
			body: JSON.stringify({ rating: 1 }),
		}),
	);

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ metadataId: "meta-put", rating: 1 });
	expect(await client().select().from(schema.userRatings)).toMatchObject([{ metadataId: "meta-put", rating: 1 }]);
});

test("PUT /me/ratings/:metadataId refuses a bucket above loved", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertMovieMediaFile(client(), "/media/rated-range.mkv", "meta-range");

	const response = await postRating({ metadataId: "meta-range", rating: 3 });

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_request" });
	expect(await client().select().from(schema.userRatings)).toEqual([]);
});
