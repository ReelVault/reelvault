import { expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { systemSettingsStore } from "@/config/system-settings.store";
import { issueCastLink } from "@/modules/streaming/cast/cast-url.service";
import { playlistService } from "@/modules/streaming/playlist/playlist.service";
import { segmentService } from "@/modules/streaming/segments/segment.service";
import { sessionLifecycleService } from "@/modules/streaming/sessions/session-lifecycle.service";
import { pluginAccessBus } from "@/system/extensions/plugin.access";

import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { useStreamRouteFixtures } from "../../../../../tests/helpers/stream-route.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";

const { castStreamRoutes } = await import("./cast-stream.routes");
const app = new Elysia().use(domainErrorsMiddleware).use(castStreamRoutes);
const { client } = useTestDatabase();
const { stubs, unregisterPolicies } = useStreamRouteFixtures(client);

/** A link minted for `session-1` as the owner `user-1` sees it: the same claims a cast-url call would mint. */
function castLinkFor(sessionId = "session-1", now?: number): string {
	return issueCastLink({ sessionId, mediaFileId: "media-file-1", userId: "user-1" }, now).link;
}

function liveSession(): MethodStub {
	return stubMethod(sessionLifecycleService, "getSessionAccess", () => ({ mediaFileId: "media-file-1", profileId: "profile-1" }));
}

test("serves the playlist to a cast link without a session cookie", async () => {
	systemSettingsStore.setRuntimeValue("cast.enabled", true);
	stubs.push(liveSession());
	stubs.push(stubMethod(playlistService, "get", async () => new Blob(["#EXTM3U\n"])));

	const response = await app.handle(new Request(`http://localhost/playback-sessions/session-1/cast/${castLinkFor()}/playlist`));

	expect(response.status).toBe(200);
	expect(response.headers.get("Content-Type")).toBe("application/vnd.apple.mpegurl");
	expect(await response.text()).toBe("#EXTM3U\n");
});

test("extends the cast playlist request idle timeout to 255 seconds before serving its manifest and restores it after", async () => {
	systemSettingsStore.setRuntimeValue("cast.enabled", true);
	stubs.push(liveSession());
	stubs.push(stubMethod(playlistService, "get", async () => new Blob(["#EXTM3U\n"])));
	// A real socket is required: the `app.handle()` path has no Bun server to extend.
	const listening = new Elysia().use(domainErrorsMiddleware).use(castStreamRoutes).listen({ port: 0, hostname: "127.0.0.1" });
	const server = listening.server;
	if (!server) throw new Error("test setup: listening cast routes have no server");
	const timeouts = stubMethod(server, "timeout", () => undefined);

	try {
		const response = await fetch(`http://127.0.0.1:${server.port}/playback-sessions/session-1/cast/${castLinkFor()}/playlist`);

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("application/vnd.apple.mpegurl");
		expect(await response.text()).toBe("#EXTM3U\n");
		expect(timeouts.calls).toHaveLength(2);
		expect(timeouts.calls[0]?.[1]).toBe(255);
		expect(timeouts.calls[1]?.[1]).toBe(30);
	} finally {
		timeouts.restore();
		await listening.stop(true);
	}
});

test("refuses a cast link while casting is switched off", async () => {
	stubs.push(liveSession());

	const response = await app.handle(new Request(`http://localhost/playback-sessions/session-1/cast/${castLinkFor()}/playlist`));

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "cast.disabled" });
});

test("refuses a cast link on a session other than the one it was minted for", async () => {
	systemSettingsStore.setRuntimeValue("cast.enabled", true);
	stubs.push(liveSession());

	const response = await app.handle(new Request(`http://localhost/playback-sessions/session-2/cast/${castLinkFor()}/playlist`));

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "cast.link_mismatch" });
});

test("refuses an expired cast link, and the error reports the route with the link redacted", async () => {
	systemSettingsStore.setRuntimeValue("cast.enabled", true);
	stubs.push(liveSession());
	// A link minted at epoch zero expires four hours later, long before now.
	const expired = castLinkFor("session-1", 0);

	const response = await app.handle(new Request(`http://localhost/playback-sessions/session-1/cast/${expired}/playlist`));

	expect(response.status).toBe(401);
	expect(await response.json()).toMatchObject({
		code: "cast.link_expired",
		instance: "/playback-sessions/session-1/cast/:link/playlist",
	});
});

test("the stream-access policy still refuses a cast playlist for media it denies", async () => {
	systemSettingsStore.setRuntimeValue("cast.enabled", true);
	stubs.push(liveSession());
	unregisterPolicies.push(
		pluginAccessBus.register("test-plugin", {
			id: "region-block",
			beforeAccess: () => ({ allowed: false, code: "stream.region_blocked", message: "Not available in your region" }),
		}),
	);

	const response = await app.handle(new Request(`http://localhost/playback-sessions/session-1/cast/${castLinkFor()}/playlist`));

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "stream.plugin_denied" });
});

test("a cast link no longer opens a session that has ended", async () => {
	systemSettingsStore.setRuntimeValue("cast.enabled", true);
	stubs.push(stubMethod(sessionLifecycleService, "getSessionAccess", () => undefined));

	const response = await app.handle(new Request(`http://localhost/playback-sessions/session-1/cast/${castLinkFor()}/playlist`));

	expect(response.status).toBe(404);
	expect(await response.json()).toMatchObject({ code: "stream.session_not_found" });
});

test("refuses a cast link once its session plays a different media file", async () => {
	systemSettingsStore.setRuntimeValue("cast.enabled", true);
	stubs.push(stubMethod(sessionLifecycleService, "getSessionAccess", () => ({ mediaFileId: "media-file-2", profileId: "profile-1" })));

	const response = await app.handle(new Request(`http://localhost/playback-sessions/session-1/cast/${castLinkFor()}/playlist`));

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "cast.link_mismatch" });
});

test("serves a segment to a cast link with the same headers and bytes as the owner route", async () => {
	systemSettingsStore.setRuntimeValue("cast.enabled", true);
	stubs.push(liveSession());
	stubs.push(stubMethod(segmentService, "get", async () => new Blob([new Uint8Array([1, 2, 3, 4])])));

	const response = await app.handle(new Request(`http://localhost/playback-sessions/session-1/cast/${castLinkFor()}/segments/seg_5.m4s`));

	expect(response.status).toBe(200);
	expect(response.headers.get("Content-Type")).toBe("video/iso.segment");
	expect(response.headers.get("Cache-Control")).toBe("private, max-age=3600, immutable");
	expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3, 4]);
});
