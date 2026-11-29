import { afterEach, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/domain-errors.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilesRepository } from "@/repositories/profiles.repository";
import { pluginAccessBus } from "@/system/extensions/plugin.access";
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
