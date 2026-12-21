import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { ProcessManager } from "@/modules/streaming/ffmpeg/process.manager";
import { playlistFileCache } from "@/modules/streaming/playlist/playlist.cache";
import { PLAYLIST_FILE_NAME } from "@/modules/streaming/utils/segment-name.utils";

import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { createMockPlaybackDecision } from "../../../../tests/helpers/streaming.helper";
import { streamingManager } from "./streaming.manager";

const sessionIds: string[] = [];

const decision = createMockPlaybackDecision({ mode: "direct-stream", videoTranscode: false, audioTranscode: false, reason: "test" });

const noOp = (): void => {
	// intentionally empty
};
const noOpAsync = (): Promise<void> => Promise.resolve();

afterEach(async () => {
	await Promise.all(sessionIds.splice(0).map((sessionId) => streamingManager.discardSession(sessionId)));
	streamingManager.configureLifecycleCallbacks({
		cancelOperation: noOpAsync,
		onSessionStarted: noOp,
		onSessionEnded: noOp,
	});
});

describe("streaming session isolation", () => {
	test("keeps ownership and media-file bindings separate for concurrent sessions", () => {
		const firstSessionId = "session-isolation-a";
		const secondSessionId = "session-isolation-b";
		sessionIds.push(firstSessionId, secondSessionId);

		streamingManager.registerSession(firstSessionId, {
			mediaFileId: "same-media-file",
			profileId: "profile-a",
			decision,
			inputPath: "/media/a.mkv",
		});
		streamingManager.registerSession(secondSessionId, {
			mediaFileId: "same-media-file",
			profileId: "profile-b",
			decision,
			inputPath: "/media/a.mkv",
		});

		expect(streamingManager.getSessionAccess(firstSessionId)).toEqual({ mediaFileId: "same-media-file", profileId: "profile-a" });
		expect(streamingManager.getSessionAccess(secondSessionId)).toEqual({ mediaFileId: "same-media-file", profileId: "profile-b" });
	});

	test("releases a session exactly once when cleanup races", async () => {
		const sessionId = "session-release-race";
		sessionIds.push(sessionId);
		streamingManager.registerSession(sessionId, {
			mediaFileId: "media-release",
			profileId: "profile-release",
			decision,
			inputPath: "/media/r.mkv",
		});

		const [firstRelease, secondRelease] = await Promise.all([
			streamingManager.releaseSession(sessionId, "client-release"),
			streamingManager.releaseSession(sessionId, "inactivity-timeout"),
		]);

		expect([firstRelease, secondRelease].toSorted()).toEqual(["already-ended", "released"]);
		expect(streamingManager.getSessionAccess(sessionId)).toBeUndefined();
	});

	test("a second release after teardown stays idempotent, unknown ids are reported", async () => {
		const sessionId = "session-idempotent-release";
		sessionIds.push(sessionId);
		streamingManager.registerSession(sessionId, {
			mediaFileId: "media-idempotent",
			profileId: "profile-release",
			decision,
			inputPath: "/media/i.mkv",
		});

		expect(await streamingManager.releaseSession(sessionId, "client-release")).toBe("released");
		expect(await streamingManager.releaseSession(sessionId, "client-release")).toBe("already-ended");
		expect(await streamingManager.releaseSession("never-existed", "client-release")).toBe("unknown");
	});

	test("tears down the attached process when a post-attach callback fails", async () => {
		const sessionId = "session-post-attach-failure";
		sessionIds.push(sessionId);
		streamingManager.registerSession(sessionId, {
			mediaFileId: "media-post-attach",
			profileId: "profile-post-attach",
			decision,
			inputPath: "/media/a.mkv",
		});

		// The attach stub marks the session as started, as a real process attach does.
		const stubs: MethodStub[] = [
			stubMethod(ProcessManager.prototype, "startSession", (input: { session: { generation: number } }) => {
				input.session.generation = 1;

				return Promise.resolve();
			}),
			stubMethod(ProcessManager.prototype, "stopRunningProcess", noOpAsync),
			stubMethod(ProcessManager.prototype, "removeTempDirectory", noOpAsync),
		];
		const [, stopStub] = stubs;
		const callbackError = new Error("callback failed");
		streamingManager.configureLifecycleCallbacks({
			cancelOperation: noOpAsync,
			onSessionStarted: () => {
				throw callbackError;
			},
			onSessionEnded: noOp,
		});

		try {
			await expect(streamingManager.startSession({ sessionId, inputPath: "/media/a.mkv", decision })).rejects.toBe(callbackError);
			expect(stopStub?.calls).toHaveLength(1);
		} finally {
			for (const stub of stubs.splice(0).toReversed()) stub.restore();
		}
	});

	test("discarding a creating session removes it", async () => {
		const sessionId = "session-discard-creating";
		sessionIds.push(sessionId);
		streamingManager.registerSession(sessionId, {
			mediaFileId: "media-discard",
			profileId: "profile-discard",
			decision,
			inputPath: "/media/d.mkv",
		});

		await streamingManager.discardSession(sessionId);

		expect(streamingManager.getSessionAccess(sessionId)).toBeUndefined();
	});
});

describe("streaming manager buffer reads", () => {
	test("reuses the generation-keyed cache entry primed for the session when reading the buffer", async () => {
		const sessionId = "session-buffer-generation";
		sessionIds.push(sessionId);
		streamingManager.registerSession(sessionId, {
			mediaFileId: "media-buffer",
			profileId: "profile-buffer",
			decision,
			inputPath: "/media/buffer.mkv",
		});
		const generation = streamingManager.getSessionState(sessionId)?.generation;
		if (generation === undefined) throw new Error("test setup did not register a session");
		const playlistPath = streamingManager.getFilePath(sessionId, PLAYLIST_FILE_NAME);
		const playlistDir = dirname(playlistPath);
		const segmentDuration = serverConfig.stream.hlsSegmentDurationSeconds;
		await mkdir(playlistDir, { recursive: true });
		await writeFile(playlistPath, "#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:4.0,\nseg_0.m4s\n#EXTINF:4.0,\nseg_1.m4s\n");
		playlistFileCache.invalidate(sessionId);

		try {
			// The playlist service primes the shared cache at the session generation
			// before the buffer analysis reads it.
			const primed = await playlistFileCache.read(sessionId, playlistPath, segmentDuration, generation);
			if (!primed.ok) throw new Error("expected the priming playlist read to succeed");
			const analysis = await streamingManager.getBuffer(sessionId);
			const after = await playlistFileCache.read(sessionId, playlistPath, segmentDuration, generation);
			if (!after.ok) throw new Error("expected the playlist read after the buffer read to succeed");

			expect(analysis.segments).toHaveLength(2);
			// A buffer read at the same generation is a cache hit, so the primed
			// views survive it untouched instead of being re-read and re-parsed.
			expect(after.playlist).toBe(primed.playlist);
		} finally {
			playlistFileCache.invalidate(sessionId);
			await rm(playlistDir, { force: true, recursive: true });
		}
	});
});

describe("streaming manager shutdown", () => {
	test("cancels a pending switch-release timer", async () => {
		let released = false;
		// The control timer proves the wait outlasted the grace delay.
		const control = new Promise<void>((resolve) => {
			setTimeout(resolve, 20);
		});
		streamingManager.scheduleGraceRelease("session-grace-cancel", 1, async () => {
			await Promise.resolve();
			released = true;
		});

		await streamingManager.shutdown();
		await control;

		expect(released).toBe(false);
	});
});

describe("streaming sessions of one user", () => {
	test("ending a user's sessions leaves the sessions of other users playing", async () => {
		const banned = ["session-user-a1", "session-user-a2"];
		const other = "session-user-b1";
		sessionIds.push(...banned, other);
		const context = (userId: string) => ({
			userId,
			input: {},
			signature: "sig",
			subtitleLanguage: null,
			subtitlesEnabled: false,
			forcedSubtitlesOnly: false,
			subtitleId: null,
			subtitleStreamIndex: null,
			subtitleType: null,
		});
		for (const [sessionId, userId] of [
			[banned[0] as string, "user-a"],
			[banned[1] as string, "user-a"],
			[other, "user-b"],
		] as const) {
			streamingManager.registerSession(sessionId, {
				mediaFileId: "media-user",
				profileId: `profile-${userId}`,
				decision,
				inputPath: "/media/u.mkv",
			});
			streamingManager.setSessionContext(sessionId, context(userId));
		}

		expect(await streamingManager.releaseSessionsForUser("user-a", "admin.account-revoked")).toBe(2);

		expect(streamingManager.getSessionAccess("session-user-a1")).toBeUndefined();
		expect(streamingManager.getSessionAccess("session-user-a2")).toBeUndefined();
		expect(streamingManager.getSessionAccess(other)).toEqual({ mediaFileId: "media-user", profileId: "profile-user-b" });
	});
});

describe("streaming sessions of one credential or profile", () => {
	const context = (extra: { userId?: string; apiKeyId?: string | undefined }) => ({
		userId: extra.userId,
		apiKeyId: extra.apiKeyId,
		input: {},
		signature: "sig",
		subtitleLanguage: null,
		subtitlesEnabled: false,
		forcedSubtitlesOnly: false,
		subtitleId: null,
		subtitleStreamIndex: null,
		subtitleType: null,
	});

	test("ending an API key's sessions leaves the cookie sessions of the same user playing", async () => {
		const keySession = "session-key-a";
		const cookieSession = "session-cookie-a";
		const otherKeySession = "session-key-b";
		sessionIds.push(keySession, cookieSession, otherKeySession);
		for (const [sessionId, ctx] of [
			[keySession, context({ userId: "user-a", apiKeyId: "key-a" })],
			[cookieSession, context({ userId: "user-a" })],
			[otherKeySession, context({ userId: "user-a", apiKeyId: "key-b" })],
		] as const) {
			streamingManager.registerSession(sessionId, {
				mediaFileId: "media-key",
				profileId: "profile-user-a",
				decision,
				inputPath: "/media/k.mkv",
			});
			streamingManager.setSessionContext(sessionId, ctx);
		}

		expect(await streamingManager.releaseSessionsForApiKey("key-a", "api-key-revoked")).toBe(1);

		expect(streamingManager.getSessionAccess(keySession)).toBeUndefined();
		expect(streamingManager.getSessionAccess(cookieSession)).toEqual({ mediaFileId: "media-key", profileId: "profile-user-a" });
		expect(streamingManager.getSessionAccess(otherKeySession)).toEqual({ mediaFileId: "media-key", profileId: "profile-user-a" });
	});

	test("ending a profile's sessions leaves the sibling profile's sessions playing", async () => {
		const deletedProfileSession = "session-profile-deleted";
		const siblingSession = "session-profile-sibling";
		sessionIds.push(deletedProfileSession, siblingSession);
		for (const [sessionId, profileId] of [
			[deletedProfileSession, "profile-kids"],
			[siblingSession, "profile-adult"],
		] as const) {
			streamingManager.registerSession(sessionId, {
				mediaFileId: "media-profile",
				profileId,
				decision,
				inputPath: "/media/p.mkv",
			});
			streamingManager.setSessionContext(sessionId, context({ userId: "user-a" }));
		}

		expect(await streamingManager.releaseSessionsForProfile("profile-kids", "profile-deleted")).toBe(1);

		expect(streamingManager.getSessionAccess(deletedProfileSession)).toBeUndefined();
		expect(streamingManager.getSessionAccess(siblingSession)).toEqual({ mediaFileId: "media-profile", profileId: "profile-adult" });
	});
});
