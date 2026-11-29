import { afterEach, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/domain-errors.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilesRepository } from "@/repositories/profiles.repository";
import { pluginAccessBus } from "@/system/extensions/plugin.access";
import { invalidateResponseBodies } from "@/utils/response-body.cache";
import { stubSignedInSession } from "../../../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import type { MethodStub } from "../../../../tests/helpers/method-stub.helper";
import { insertPlaybackProgress } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";

const { meRoutes } = await import("./me.routes");
const app = new Elysia().use(domainErrorsMiddleware).use(meRoutes);
const { client } = useTestDatabase();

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

test("stream preferences are refused for a media file the stream-access policy denies", async () => {
	stubs.push(stubSignedInSession("user-1"));
	unregisterPolicies.push(
		pluginAccessBus.register("test-plugin", {
			id: "region-block",
			beforeAccess: () => ({ allowed: false, code: "stream.region_blocked", message: "Not available in your region" }),
		}),
	);

	const response = await app.handle(
		new Request("http://localhost/me/stream-prefs/media-file-1", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "stream.region_blocked" });
});

test("the watch-status batch answers every requested title for the active profile", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await app.handle(
		new Request("http://localhost/me/watch-statuses?ids=title-a,title-b", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		statuses: [
			{ metadataId: "title-a", status: "unwatched", progressPercent: null },
			{ metadataId: "title-b", status: "unwatched", progressPercent: null },
		],
	});
});

test("the watch-status batch refuses more than 500 titles", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const ids = Array.from({ length: 501 }, (_, index) => `t${index}`).join(",");

	const response = await app.handle(
		new Request(`http://localhost/me/watch-statuses?ids=${ids}`, {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "watch_statuses.too_many", params: { limit: 500 } });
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

	const pinned = await app.handle(new Request("http://localhost/me/continue-watching/pins/meta-pinned", { method: "PUT", headers }));
	expect(pinned.status).toBe(200);
	expect(await pinned.json()).toEqual({ success: true });
	expect(await read("profile-1")).toMatchObject({ metadata: { id: "meta-pinned" }, pinned: true });
	expect(await read("profile-2")).toMatchObject({ metadata: { id: "meta-pinned" }, pinned: false });

	const unpinned = await app.handle(new Request("http://localhost/me/continue-watching/pins/meta-pinned", { method: "DELETE", headers }));
	expect(unpinned.status).toBe(200);
	expect(await read("profile-1")).toMatchObject({ metadata: { id: "meta-pinned" }, pinned: false });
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

test("GET /me/ratings exposes the exact 0-10 value additively", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertMovieMediaFile(client(), "/media/rated.mkv", "meta-rated");
	await client().insert(schema.userRatings).values({ profileId: "profile-1", metadataId: "meta-rated", rating: 2, ratingValue: 8.5 });

	const response = await app.handle(
		new Request("http://localhost/me/ratings", { headers: { authorization: "Bearer test", "x-profile-id": "profile-1" } }),
	);

	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: Array<{ metadataId: string; rating: number; ratingValue: number | null }> };
	expect(body.data).toMatchObject([{ metadataId: "meta-rated", rating: 2, ratingValue: 8.5 }]);
});

test("GET /me/playback-progress exposes the title's exact rating value additively", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertMovieMediaFile(client(), "/media/rated-progress.mkv", "meta-rated-progress");
	await client()
		.insert(schema.userRatings)
		.values({ profileId: "profile-1", metadataId: "meta-rated-progress", rating: 1, ratingValue: 6.25 });

	const response = await app.handle(
		new Request("http://localhost/me/playback-progress/meta-rated-progress", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(200);
	const body = (await response.json()) as { ratingValue: number | null };
	expect(body.ratingValue).toBe(6.25);
});
