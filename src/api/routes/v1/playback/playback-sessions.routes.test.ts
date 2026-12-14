import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { verifyCastLink } from "@/modules/streaming/cast/cast-token.utils";
import { diagnosticsService } from "@/modules/streaming/diagnostics/diagnostics.service";
import { playlistService } from "@/modules/streaming/playlist/playlist.service";
import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";
import { segmentService } from "@/modules/streaming/segments/segment.service";
import { sessionLifecycleService } from "@/modules/streaming/sessions/session-lifecycle.service";
import { mediaChaptersRepository } from "@/repositories/media/media-chapters.repository";
import { apiKeysService } from "@/services/admin/access/api-keys.service";
import { subtitleDelayService } from "@/services/playback/preferences/subtitle-delay.service";
import { pluginAccessBus } from "@/system/extensions/plugin.access";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile, insertSeriesEpisode } from "../../../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { insertMediaMarkers, updateMediaFileDuration } from "../../../../../tests/helpers/rows.fixture";
import { useStreamRouteFixtures } from "../../../../../tests/helpers/stream-route.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";

const { mePlaybackSessionsRoutes, playbackSessionsRoutes } = await import("./playback-sessions.routes");
const app = new Elysia().use(domainErrorsMiddleware).use(playbackSessionsRoutes).use(mePlaybackSessionsRoutes);
const CAST_LINK_IN_PLAYLIST_URL = /\/cast\/([^/]+)\/playlist$/;
const { client } = useTestDatabase();
const { stubs, unregisterPolicies } = useStreamRouteFixtures(client);

/** A cast-url request from `profile-1`, the profile the owner plays through. */
function requestCastUrl(): Promise<Response> {
	return app.handle(
		new Request("http://localhost/playback-sessions/session-1/cast-links", {
			method: "POST",
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
}

/** Session-1 as the lifecycle service reports it: live, on `media-file-1`, owned by `profileId`. */
function sessionOwnedBy(profileId: string): MethodStub {
	return stubMethod(sessionLifecycleService, "getSessionAccess", () => ({ mediaFileId: "media-file-1", profileId }));
}

test("mints a cast URL that a cast receiver can open for the owned session", async () => {
	stubs.push(stubSignedInSession("user-1"));
	systemSettingsStore.setRuntimeValue("cast.enabled", true);
	stubs.push(sessionOwnedBy("profile-1"));

	const response = await requestCastUrl();

	expect(response.status).toBe(200);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	const body = (await response.json()) as { url: string; expiresAt: string };
	const link = CAST_LINK_IN_PLAYLIST_URL.exec(body.url)?.[1] ?? "";
	// The origin is the configured public URL when one is set, so the test pins the path only.
	expect(new URL(body.url).pathname).toBe(`/v1/playback-sessions/session-1/cast/${link}/playlist`);
	const expiresAt = Date.parse(body.expiresAt);
	// Four hours, measured in whole minutes so the time the request took does not move the figure.
	expect(Math.round((expiresAt - Date.now()) / 60_000)).toBe(240);
	expect(verifyCastLink(link, Date.now())).toEqual({
		status: "valid",
		claims: { sessionId: "session-1", mediaFileId: "media-file-1", userId: "user-1", expiresAt },
	});
});

test("refuses a cast URL while casting is switched off", async () => {
	stubs.push(stubSignedInSession("user-1"));
	stubs.push(sessionOwnedBy("profile-1"));

	const response = await requestCastUrl();

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "cast.disabled" });
});

test("refuses a cast URL for a session another profile owns", async () => {
	stubs.push(stubSignedInSession("user-1"));
	systemSettingsStore.setRuntimeValue("cast.enabled", true);
	stubs.push(sessionOwnedBy("profile-2"));

	const response = await requestCastUrl();

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "stream.session_not_owned" });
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

/**
 * Runs `run` against the routes on a real socket with every `server.timeout` call recorded:
 * the `app.handle()` path has no Bun server, so the extension is only observable over a socket.
 */
async function withPlaylistTimeoutSpy(run: (baseUrl: string, timeouts: MethodStub) => Promise<void>): Promise<void> {
	const listening = new Elysia()
		.use(domainErrorsMiddleware)
		.use(playbackSessionsRoutes)
		.use(mePlaybackSessionsRoutes)
		.listen({ port: 0, hostname: "127.0.0.1" });
	const server = listening.server;
	if (!server) throw new Error("test setup: listening routes have no server");
	const timeouts = stubMethod(server, "timeout", () => undefined);
	try {
		await run(`http://127.0.0.1:${server.port}`, timeouts);
	} finally {
		timeouts.restore();
		await listening.stop(true);
	}
}

test("extends the playlist request idle timeout to 255 seconds before serving its manifest", async () => {
	stubs.push(stubSignedInSession("user-1"));
	stubs.push(stubMethod(sessionLifecycleService, "getSessionAccess", () => ({ mediaFileId: "media-file-1", profileId: "profile-1" })));
	stubs.push(stubMethod(playlistService, "get", async () => new Blob(["#EXTM3U\n"])));

	await withPlaylistTimeoutSpy(async (baseUrl, timeouts) => {
		const response = await fetch(`${baseUrl}/playback-sessions/session-1/playlist`, {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		});

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("application/x-mpegURL");
		expect(await response.text()).toBe("#EXTM3U\n");
		expect(timeouts.calls).toHaveLength(1);
		expect(timeouts.calls[0]?.[1]).toBe(255);
	});
});

test("keeps the global idle timeout on the playback sessions list", async () => {
	stubs.push(stubSignedInSession("user-1"));

	await withPlaylistTimeoutSpy(async (baseUrl, timeouts) => {
		const response = await fetch(`${baseUrl}/me/playback-sessions`, {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ data: [] });
		expect(timeouts.calls).toHaveLength(0);
	});
});

/** One live session of `profile-1` on `mediaFileId`, as the streaming manager reports it. */
function stubProfileSession(mediaFileId: string): void {
	stubs.push(
		stubMethod(streamingManager, "listSessionsForProfile", () => [
			{
				sessionId: "session-duration",
				mediaFileId,
				mode: "direct-stream",
				state: "active",
				startedAt: 1_700_000_000_000,
				lastActivity: 1_700_000_060_000,
				lastPositionSeconds: 120,
				lastPaused: false,
			},
		]),
	);
}

async function requestMyPlaybackSessions(): Promise<Response> {
	return await app.handle(
		new Request("http://localhost/me/playback-sessions", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
}

test("a session on a file with a known duration reports that duration", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-session-duration.mkv");
	await updateMediaFileDuration(client(), mediaFileId, 5421);
	stubProfileSession(mediaFileId);

	const response = await requestMyPlaybackSessions();

	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: Array<{ durationSeconds: number | null }> };
	expect(body.data).toHaveLength(1);
	expect(body.data[0]?.durationSeconds).toBe(5421);
});

test("the title's display fields ride only with include=display", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-session-display.mkv");
	stubProfileSession(mediaFileId);

	const core = await requestMyPlaybackSessions();
	const shown = await app.handle(
		new Request("http://localhost/me/playback-sessions?include=display", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
	const coreBody = (await core.json()) as { data: Array<Record<string, unknown>> };
	const shownBody = (await shown.json()) as { data: Array<Record<string, unknown>> };

	expect(coreBody.data[0]).not.toHaveProperty("metadataId");
	expect(coreBody.data[0]).not.toHaveProperty("episodeTitle");
	expect(shownBody.data[0]?.metadataId).toEqual(expect.any(String));
});

test("a session on a file with an unknown duration reports a null duration", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-session-unknown-duration.mkv");
	stubProfileSession(mediaFileId);

	const response = await requestMyPlaybackSessions();

	expect(response.status).toBe(200);
	const body = (await response.json()) as { data: Array<{ durationSeconds: number | null }> };
	expect(body.data).toHaveLength(1);
	expect(body.data[0]?.durationSeconds).toBeNull();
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

test("the playback view's episode section carries its media files", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const { episodeId } = await insertSeriesEpisode(client(), null);
	const [file] = await client()
		.select({ id: schema.mediaFiles.id })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.episodeId, episodeId));
	if (file === undefined) throw new Error("Expected the episode's media file");

	const response = await app.handle(
		new Request(`http://localhost/playback-sessions/view/${file.id}?include=episode`, {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
	const body = (await response.json()) as { episode?: { id: string; mediaFiles?: Array<{ id: string }> } };

	expect(response.status).toBe(200);
	expect(body.episode?.id).toBe(episodeId);
	expect(body.episode?.mediaFiles?.map((media) => media.id)).toEqual([file.id]);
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
		new Request(`http://localhost/playback-sessions/view/${mediaFileId}?include=segments,segmentModes`, {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(200);
	const body = (await response.json()) as { segmentModes: Record<string, string>; segments: Array<Record<string, unknown>> };
	expect(body.segmentModes.intro).toBe("ask");
	expect(body.segments).toEqual([{ markerId: "marker-intro", type: "intro", mode: "ask", autoSkip: false, offer: true }]);
});

test("the playback view response carries the selected file's chapters", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-with-chapters.mkv");
	await mediaChaptersRepository.replaceChaptersForMediaFile(mediaFileId, [{ title: "Opening", startSeconds: 0, endSeconds: 90, index: 0 }]);

	const response = await app.handle(
		new Request(`http://localhost/playback-sessions/view/${mediaFileId}?include=chapters`, {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(200);
	const body = (await response.json()) as { chapters: Array<Record<string, unknown>> };
	expect(body.chapters).toEqual([
		{
			id: (await mediaChaptersRepository.findByMediaFileId(mediaFileId))[0]?.id,
			title: "Opening",
			startSeconds: 0,
			endSeconds: 90,
			index: 0,
		},
	]);
});

test("the playback view response has no chapters field when the file has none", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-without-chapters.mkv");

	const response = await app.handle(
		new Request(`http://localhost/playback-sessions/view/${mediaFileId}?include=chapters`, {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(200);
	const body = (await response.json()) as Record<string, unknown>;
	expect("chapters" in body).toBe(false);
});

function stubCreatedSession(): MethodStub {
	const created = stubMethod(sessionLifecycleService, "createPlaybackSession", () =>
		Promise.resolve({
			operationId: "operation-1",
			mode: "direct-stream",
			sessionId: "session-1",
			reasons: { video: { code: "direct" }, audio: { code: "direct" } },
			hdrStatus: "direct",
			audioStreamIndex: null,
			subtitleLanguage: null,
			subtitlesEnabled: false,
			forcedSubtitlesOnly: false,
			subtitleId: null,
			subtitleStreamIndex: null,
			subtitleType: null,
			queue: { position: 2, total: 5 },
			segmentModes: {
				intro: "ask",
				credits: "ask",
				recap: "ask",
				preview: "ask",
				chapter: "ask",
				highlight: "ask",
			},
		}),
	);
	stubs.push(created);

	return created;
}

/** A full-scope API key of `user-1`, as the derive resolves an `x-api-key` request. */
function stubFullApiKey(): void {
	stubs.push(
		stubMethod(apiKeysService, "authenticate", async () => ({
			id: "key-1",
			scope: "full",
			expiresAt: null,
			user: { id: "user-1", name: "User", email: "user-1@example.com", role: "user", banned: false, banExpires: null },
		})),
	);
}

function createSessionRequest(mediaFileId: string, idempotencyKey: string): Request {
	return new Request("http://localhost/playback-sessions", {
		method: "POST",
		headers: {
			authorization: "Bearer test",
			"x-profile-id": "profile-1",
			"content-type": "application/json",
			"idempotency-key": idempotencyKey,
		},
		body: JSON.stringify({ mediaFileId }),
	});
}

test("playback session creation returns the selected file's chapters", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-session-chapters.mkv");
	await mediaChaptersRepository.replaceChaptersForMediaFile(mediaFileId, [
		{ title: "Chapter one", startSeconds: 0, endSeconds: 120, index: 0 },
	]);
	stubCreatedSession();

	const response = await app.handle(createSessionRequest(mediaFileId, "chapters-key-1"));

	expect(response.status).toBe(201);
	const body = (await response.json()) as { chapters: Array<Record<string, unknown>> };
	expect(body.chapters).toEqual([
		{
			id: (await mediaChaptersRepository.findByMediaFileId(mediaFileId))[0]?.id,
			title: "Chapter one",
			startSeconds: 0,
			endSeconds: 120,
			index: 0,
		},
	]);
});

test("playback session creation has no chapters field when the file has none", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-session-no-chapters.mkv");
	stubCreatedSession();

	const response = await app.handle(createSessionRequest(mediaFileId, "no-chapters-key-1"));

	expect(response.status).toBe(201);
	expect("chapters" in ((await response.json()) as Record<string, unknown>)).toBe(false);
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

test("the playback view carries the effective subtitle delay", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-delay.mkv");
	await subtitleDelayService.setSeries("movie-1", -2_500, "profile-1");

	const response = await app.handle(
		new Request(`http://localhost/playback-sessions/view/${mediaFileId}?include=subtitleDelayMs`, {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(200);
	expect(((await response.json()) as { subtitleDelayMs: number }).subtitleDelayMs).toBe(-2_500);
});

test("the playback view without include answers only the file, its title and the effective preferences", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-view-core.mkv");
	await insertMediaMarkers(client(), {
		id: "marker-core",
		mediaFileId,
		type: "intro",
		startSeconds: 0,
		endSeconds: 30,
		source: "manual",
	});

	const response = await app.handle(
		new Request(`http://localhost/playback-sessions/view/${mediaFileId}`, {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(200);
	const body = (await response.json()) as Record<string, unknown>;
	expect(Object.keys(body).toSorted()).toEqual(["effectivePreferences", "mediaFile", "metadata"]);
});

test("the playback view with include=markers,subtitles adds exactly those sections", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-view-included.mkv");
	await insertMediaMarkers(client(), {
		id: "marker-included",
		mediaFileId,
		type: "intro",
		startSeconds: 0,
		endSeconds: 30,
		source: "manual",
	});

	const response = await app.handle(
		new Request(`http://localhost/playback-sessions/view/${mediaFileId}?include=markers,subtitles`, {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(200);
	const body = (await response.json()) as { markers: Array<Record<string, unknown>>; subtitles: unknown[] };
	expect(Object.keys(body).toSorted()).toEqual(["effectivePreferences", "markers", "mediaFile", "metadata", "subtitles"]);
	expect(body.markers.map((marker) => [marker.id, marker.type, marker.startSeconds, marker.endSeconds, marker.source])).toEqual([
		["marker-included", "intro", 0, 30, "manual"],
	]);
	expect(body.subtitles).toEqual([]);
});

test("the playback view refuses an unknown include section", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-view-unknown-include.mkv");

	const response = await app.handle(
		new Request(`http://localhost/playback-sessions/view/${mediaFileId}?include=bogus`, {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_include" });
});

test("playback session creation carries the effective subtitle delay", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-session-delay.mkv");
	await subtitleDelayService.setForFile(mediaFileId, 1_200, "profile-1");
	stubCreatedSession();

	const response = await app.handle(createSessionRequest(mediaFileId, "delay-key-1"));

	expect(response.status).toBe(201);
	expect(((await response.json()) as { subtitleDelayMs: number }).subtitleDelayMs).toBe(1_200);
});

test("playback session creation hands the signed-in auth session id to the lifecycle as its caller", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-session-caller.mkv");
	const created = stubCreatedSession();

	const response = await app.handle(createSessionRequest(mediaFileId, "caller-key-1"));

	expect(response.status).toBe(201);
	// The handed-over caller is the invariant: the lifecycle stamps it onto the
	// session, and session revocation later ends every stream started under it.
	expect(created.calls[0]?.[3]).toMatchObject({ userId: "user-1", authSessionId: "user-1-session" });
});

test("playback session creation hands the presented API key id to the lifecycle as its caller", async () => {
	stubFullApiKey();
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-session-key-caller.mkv");
	const created = stubCreatedSession();

	const response = await app.handle(
		new Request("http://localhost/playback-sessions", {
			method: "POST",
			headers: {
				"x-api-key": "rv_test",
				"x-profile-id": "profile-1",
				"content-type": "application/json",
				"idempotency-key": "caller-key-api-1",
			},
			body: JSON.stringify({ mediaFileId }),
		}),
	);

	expect(response.status).toBe(201);
	// The handed-over caller is the invariant: the lifecycle stamps it onto the
	// session, and revoking the key later ends every stream started under it.
	expect(created.calls[0]?.[3]).toMatchObject({ userId: "user-1", apiKeyId: "key-1" });
});

function commandRequest(path: string): Request {
	return new Request(`http://localhost${path}`, {
		method: "POST",
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1", "content-type": "application/json" },
		body: JSON.stringify({ type: "seek", relative: -10 }),
	});
}

test("a playback command to an owned session's commands route answers with the command and its delivery", async () => {
	stubs.push(stubSignedInSession("user-1"));
	stubs.push(sessionOwnedBy("profile-1"));

	const response = await app.handle(commandRequest("/playback-sessions/session-1/commands"));

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ delivered: false, command: "seek", relative: -10 });
});

test("the former event command path has no v1 route", async () => {
	stubs.push(stubSignedInSession("user-1"));
	stubs.push(sessionOwnedBy("profile-1"));

	const response = await app.handle(commandRequest("/events/playback-sessions/session-1/command"));

	expect(response.status).toBe(404);
});

function stubSwitchedSession(): MethodStub {
	const switched = stubMethod(sessionLifecycleService, "switchPlaybackSession", () =>
		Promise.resolve({
			operationId: "operation-2",
			mode: "transcode",
			sessionId: "session-2",
			reasons: { video: { code: "video.transcode" }, audio: { code: "audio.copy" } },
			hdrStatus: "direct",
			audioStreamIndex: 2,
			subtitleLanguage: "eng",
			subtitlesEnabled: true,
			forcedSubtitlesOnly: false,
			subtitleId: "sub-eng",
			subtitleStreamIndex: null,
			subtitleType: "external",
			queue: { position: 2, total: 5 },
			segmentModes: {
				intro: "ask",
				credits: "ask",
				recap: "ask",
				preview: "ask",
				chapter: "ask",
				highlight: "ask",
			},
			playlistUrl: "/v1/playback-sessions/session-2/playlist",
			positionSeconds: 120,
			replacedSessionId: "session-1",
		}),
	);
	stubs.push(switched);

	return switched;
}

function switchRequest(body: Record<string, unknown> = {}): Request {
	return new Request("http://localhost/playback-sessions/session-1/switch", {
		method: "POST",
		headers: { authorization: "Bearer test", "x-profile-id": "profile-1", "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

test("switch returns the replacement session, playlist URL and current position", async () => {
	stubs.push(stubSignedInSession("user-1"));
	stubs.push(stubMethod(sessionLifecycleService, "getSessionAccess", () => ({ mediaFileId: "media-file-1", profileId: "profile-1" })));
	stubSwitchedSession();

	const response = await app.handle(switchRequest({ maxBitrateKbps: 900 }));

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		sessionId: "session-2",
		playlistUrl: "/v1/playback-sessions/session-2/playlist",
		positionSeconds: 120,
		replacedSessionId: "session-1",
	});
});

test("playback session switch hands the signed-in auth session id to the lifecycle as its caller", async () => {
	stubs.push(stubSignedInSession("user-1"));
	stubs.push(stubMethod(sessionLifecycleService, "getSessionAccess", () => ({ mediaFileId: "media-file-1", profileId: "profile-1" })));
	const switched = stubSwitchedSession();

	const response = await app.handle(switchRequest({ maxBitrateKbps: 900 }));

	expect(response.status).toBe(200);
	// The handed-over caller is the invariant: the lifecycle stamps it onto the
	// replacement session, and session revocation later ends its streams.
	expect(switched.calls[0]?.[4]).toMatchObject({ userId: "user-1", authSessionId: "user-1-session" });
});

test("playback session switch hands the presented API key id to the lifecycle as its caller", async () => {
	stubFullApiKey();
	stubs.push(stubMethod(sessionLifecycleService, "getSessionAccess", () => ({ mediaFileId: "media-file-1", profileId: "profile-1" })));
	const switched = stubSwitchedSession();

	const response = await app.handle(
		new Request("http://localhost/playback-sessions/session-1/switch", {
			method: "POST",
			headers: { "x-api-key": "rv_test", "x-profile-id": "profile-1", "content-type": "application/json" },
			body: JSON.stringify({ maxBitrateKbps: 900 }),
		}),
	);

	expect(response.status).toBe(200);
	// The handed-over caller is the invariant: the lifecycle stamps it onto the
	// replacement session, and revoking the key later ends its streams.
	expect(switched.calls[0]?.[4]).toMatchObject({ userId: "user-1", apiKeyId: "key-1" });
});

test("switch refuses another profile's session", async () => {
	stubs.push(stubSignedInSession("user-1"));
	stubs.push(stubMethod(sessionLifecycleService, "getSessionAccess", () => ({ mediaFileId: "media-file-1", profileId: "profile-2" })));

	const response = await app.handle(switchRequest({ maxBitrateKbps: 900 }));

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "stream.session_not_owned" });
});

test("switch reports the disabled feature flag with a stable code", async () => {
	stubs.push(stubSignedInSession("user-1"));
	stubs.push(stubMethod(sessionLifecycleService, "getSessionAccess", () => ({ mediaFileId: "media-file-1", profileId: "profile-1" })));
	systemSettingsStore.setRuntimeValue("playback.liveSwitchEnabled", false);

	const response = await app.handle(switchRequest({ maxBitrateKbps: 900 }));

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "stream.live_switch_disabled" });
});

/** The stored session and creation context the read route rebuilds its core from. */
function stubStoredSession(): void {
	stubs.push(sessionOwnedBy("profile-1"));
	stubs.push(
		stubMethod(streamingManager, "getSession", () => ({
			id: "session-1",
			mediaFileId: "media-file-1",
			profileId: "profile-1",
			decision: {
				mode: "direct-stream",
				videoTranscode: false,
				audioTranscode: false,
				reason: "test decision",
				reasons: {
					video: { code: "video.copy", params: { codec: "h264" } },
					audio: { code: "audio.copy", params: { codec: "aac" } },
				},
				audioStreamIndex: 1,
			},
			inputPath: "/media/movie.mkv",
			mode: "direct-stream",
			tempDir: "/tmp/session-1",
			operationId: "operation-1",
			createdAt: 1_700_000_000_000,
			generation: 1,
			process: null,
			startTime: 120,
			lastActivity: 1_700_000_060_000,
			state: "active",
			durationMs: 5_400_000,
			transcodePositionMs: null,
			transcodePercent: null,
			transcodeSpeed: null,
		})),
	);
	stubs.push(
		stubMethod(streamingManager, "getSessionContext", () => ({
			userId: "user-1",
			input: {},
			signature: "direct-stream|-|-| |h264|1|sub-1",
			operationId: "operation-1",
			subtitleLanguage: "eng",
			subtitlesEnabled: true,
			forcedSubtitlesOnly: false,
			subtitleId: "sub-1",
			subtitleStreamIndex: 3,
			subtitleType: "embedded",
		})),
	);
}

function requestPlaybackSession(suffix: string): Promise<Response> {
	return app.handle(
		new Request(`http://localhost/playback-sessions/session-1${suffix}`, {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
}

const CORE_KEYS = [
	"audioStreamIndex",
	"forcedSubtitlesOnly",
	"heartbeatIntervalMs",
	"mode",
	"operationId",
	"reasons",
	"sessionId",
	"subtitleId",
	"subtitleLanguage",
	"subtitleStreamIndex",
	"subtitleType",
	"subtitlesEnabled",
];

test("a session read by its owner answers only the stored core fields", async () => {
	stubs.push(stubSignedInSession("user-1"));
	stubStoredSession();

	const response = await requestPlaybackSession("");

	expect(response.status).toBe(200);
	const body = (await response.json()) as Record<string, unknown>;
	expect(Object.keys(body).toSorted()).toEqual(CORE_KEYS);
	expect(body).toEqual({
		operationId: "operation-1",
		mode: "direct-stream",
		sessionId: "session-1",
		reasons: {
			video: { code: "video.copy", params: { codec: "h264" } },
			audio: { code: "audio.copy", params: { codec: "aac" } },
		},
		audioStreamIndex: 1,
		subtitleLanguage: "eng",
		subtitlesEnabled: true,
		forcedSubtitlesOnly: false,
		heartbeatIntervalMs: 10_000,
		subtitleId: "sub-1",
		subtitleStreamIndex: 3,
		subtitleType: "embedded",
	});
});

test("a session read with fields answers only the named core fields", async () => {
	stubs.push(stubSignedInSession("user-1"));
	stubStoredSession();

	const projected = await requestPlaybackSession("?fields=sessionId");

	expect(projected.status).toBe(200);
	expect(await projected.json()).toEqual({ sessionId: "session-1" });

	const full = await requestPlaybackSession("");

	expect(full.status).toBe(200);
	expect(Object.keys((await full.json()) as Record<string, unknown>).toSorted()).toEqual(CORE_KEYS);
});

test("the transcode include on a session read equals the standalone transcode route body", async () => {
	stubs.push(stubSignedInSession("user-1"));
	stubStoredSession();
	stubs.push(
		stubMethod(diagnosticsService, "getTranscodeProgress", async () => ({
			sessionId: "session-1",
			mediaFileId: "media-file-1",
			state: "completed" as const,
			active: false,
			segmentDuration: 6,
			segments: 10,
			transcodedSeconds: 60,
			transcodedUntil: 60,
			duration: 5400,
			remainingSeconds: 5340,
			progressPercent: 1.11,
			ranges: [{ startTime: 0, endTime: 60, startSegment: 0, endSegment: 9, segmentCount: 10 }],
		})),
	);

	const standalone = await app.handle(
		new Request("http://localhost/playback-sessions/session-1/transcode-progress", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
	const response = await requestPlaybackSession("?include=transcode");

	expect(standalone.status).toBe(200);
	expect(response.status).toBe(200);
	const body = (await response.json()) as { transcode: Record<string, unknown> };
	expect(Object.keys(body).toSorted()).toEqual([...CORE_KEYS, "transcode"]);
	expect(body.transcode).toEqual(await standalone.json());
});

test("the diagnostics include on a session read equals the standalone diagnostics route body", async () => {
	stubs.push(stubSignedInSession("user-1"));
	stubStoredSession();
	stubs.push(
		stubMethod(diagnosticsService, "getDiagnostics", async () => ({
			mediaFileId: "media-file-1",
			source: {
				container: "matroska",
				sizeBytes: 1000,
				duration: 5400,
				bitrateKbps: 8000,
				videoCodec: "h264",
				videoProfile: "High",
				width: 1920,
				height: 1080,
				aspectRatio: "1920:1080",
				frameRate: "24",
				pixelFormat: "yuv420p",
				colorRange: "tv",
				audioStreamIndex: 1,
				audioCodec: "aac",
				audioChannels: 2,
				audioChannelLayout: "stereo",
				audioLanguage: "eng",
				audioTitle: null,
				audioBitrateKbps: 128,
			},
			session: {
				operationId: "operation-1",
				mode: "direct-stream" as const,
				videoTranscode: false,
				audioTranscode: false,
				videoEncoder: "copy",
				audioEncoder: "copy",
				targetVideoBitrateKbps: null,
				hwaccel: "software",
				hdrStatus: "direct" as const,
				audioFilters: "",
				audioFilterReason: "none" as const,
				reasons: {
					video: { code: "video.copy", params: { codec: "h264" } },
					audio: { code: "audio.copy", params: { codec: "aac" } },
				},
				startTime: 120,
				startedAt: "2026-01-01T00:00:00.000Z",
				lastActivityAt: "2026-01-01T00:01:00.000Z",
				processId: null,
				processExitCode: null,
				encodePositionSeconds: null,
				encodePercent: null,
				encodeSpeed: null,
			},
			buffer: null,
		})),
	);

	const standalone = await app.handle(
		new Request("http://localhost/playback-sessions/session-1/diagnostics", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
	const response = await requestPlaybackSession("?include=diagnostics");

	expect(standalone.status).toBe(200);
	expect(response.status).toBe(200);
	const body = (await response.json()) as { diagnostics: Record<string, unknown> };
	expect(Object.keys(body).toSorted()).toEqual([...CORE_KEYS, "diagnostics"].toSorted());
	expect(body.diagnostics).toEqual(await standalone.json());
});

test("a session read refuses an unknown include", async () => {
	stubs.push(stubSignedInSession("user-1"));
	stubStoredSession();

	const response = await requestPlaybackSession("?include=bogus");

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_include" });
});

test("a session read answers the same not-found for another profile's session", async () => {
	stubs.push(stubSignedInSession("user-1"));
	stubs.push(sessionOwnedBy("profile-2"));

	const response = await requestPlaybackSession("");

	expect(response.status).toBe(404);
	expect(await response.json()).toMatchObject({ code: "stream.session_not_found" });
});
