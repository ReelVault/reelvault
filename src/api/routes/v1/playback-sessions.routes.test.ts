import { afterEach, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/domain-errors.middleware";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { segmentService } from "@/modules/streaming/segments/segment.service";
import { sessionLifecycleService } from "@/modules/streaming/sessions/session-lifecycle.service";
import { profilesRepository } from "@/repositories/profiles.repository";
import { pluginAccessBus } from "@/system/extensions/plugin.access";
import { stubSignedInSession } from "../../../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { insertMediaMarkers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";

const { playbackSessionsRoutes } = await import("./playback-sessions.routes");
const app = new Elysia().use(domainErrorsMiddleware).use(playbackSessionsRoutes);
const { client } = useTestDatabase();

const stubs: MethodStub[] = [];
const unregisterPolicies: Array<() => void> = [];

beforeEach(async () => {
	profilesRepository.invalidateCached("profile-1");
	await client().insert(schema.users).values({ id: "user-1", name: "User", email: "user@example.com", emailVerified: true });
	await client().insert(schema.profiles).values({ id: "profile-1", userId: "user-1", name: "Ada" });
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	for (const unregister of unregisterPolicies.splice(0)) unregister();
	profilesRepository.invalidateCached("profile-1");
	systemSettingsStore.clearRuntimeValues();
});

test("playlist is refused when the stream-access policy denies the session's media", async () => {
	stubs.push(stubSignedInSession("user-1"));
	// The session is live and owned by profile-1; only the policy refuses it.
	stubs.push(stubMethod(sessionLifecycleService, "getSessionAccess", () => ({ mediaFileId: "media-file-1", profileId: "profile-1" })));
	unregisterPolicies.push(
		pluginAccessBus.register("test-plugin", {
			id: "region-block",
			beforeAccess: () => ({ allowed: false, code: "stream.region_blocked", message: "Not available in your region" }),
		}),
	);

	const response = await app.handle(
		new Request("http://localhost/playback-sessions/session-1/playlist", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "stream.region_blocked" });
});

test("serves an owned media segment with immutable headers and its bytes", async () => {
	stubs.push(stubSignedInSession("user-1"));
	stubs.push(stubMethod(sessionLifecycleService, "getSessionAccess", () => ({ mediaFileId: "media-file-1", profileId: "profile-1" })));
	stubs.push(stubMethod(segmentService, "get", async () => new Blob([new Uint8Array([1, 2, 3, 4])])));

	const response = await app.handle(
		new Request("http://localhost/playback-sessions/session-1/segments/seg_5.m4s", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(200);
	expect(response.headers.get("Content-Type")).toBe("video/iso.segment");
	expect(response.headers.get("Cache-Control")).toBe("private, max-age=3600, immutable");
	// Bun already advertises byte ranges for a file body; the route repeats it.
	expect([
		...new Set(
			response.headers
				.get("Accept-Ranges")
				?.split(",")
				.map((unit) => unit.trim()),
		),
	]).toEqual(["bytes"]);
	expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3, 4]);
});

test("serves the init segment with the mp4 content type", async () => {
	stubs.push(stubSignedInSession("user-1"));
	stubs.push(stubMethod(sessionLifecycleService, "getSessionAccess", () => ({ mediaFileId: "media-file-1", profileId: "profile-1" })));
	stubs.push(stubMethod(segmentService, "get", async () => new Blob(["init-bytes"])));

	const response = await app.handle(
		new Request("http://localhost/playback-sessions/session-1/segments/init.mp4", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(200);
	expect(response.headers.get("Content-Type")).toBe("video/mp4");
	expect(await response.text()).toBe("init-bytes");
});

test("the playback view response carries segment modes and decisions", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-with-intro.mkv");
	await insertMediaMarkers(client(), {
		id: "marker-intro",
		mediaFileId,
		type: "intro",
		startSeconds: 0,
		endSeconds: 30,
		source: "manual",
	});
	systemSettingsStore.setRuntimeValue("markers.segmentMode.intro", "ask");

	const response = await app.handle(
		new Request(`http://localhost/playback-sessions/view/${mediaFileId}`, {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(200);
	const body = (await response.json()) as { segmentModes: Record<string, string>; segments: Array<Record<string, unknown>> };
	expect(body.segmentModes.intro).toBe("ask");
	expect(body.segments).toEqual([{ markerId: "marker-intro", type: "intro", mode: "ask", autoSkip: false, offer: true }]);
});

test("playback session creation rejects a missing idempotency key", async () => {
	const response = await app.handle(
		new Request("http://localhost/playback-sessions", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ mediaFileId: "file-1" }),
		}),
	);

	expect(response.status).toBe(400);
	expect(((await response.json()) as { code: string }).code).toBe("validation.invalid_request");
});
