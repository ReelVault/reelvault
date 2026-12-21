import { afterAll, afterEach, describe, expect, it } from "bun:test";

import { rejectPluginHook } from "@reelvault/sdk/plugin";
import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { SOFTWARE_HWACCEL } from "@/integrations/ffmpeg/capabilities/hwaccel.utils";
import type { SessionLifecycleRuntime } from "@/modules/streaming/sessions/session-lifecycle.service";
import type { PlaybackSessionInput } from "@/modules/streaming/streaming.types";
import { unrestrictedPolicy } from "@/services/users/profiles/profile-policy.service";
import type { PluginCandidateHook } from "@/system/extensions/plugin.hooks";

import { insertMovieMediaFile } from "../helpers/media.fixture";
import { mockModuleWithRealExports, restoreModuleMocks } from "../helpers/module-mock.helper";
import { useTestDatabase } from "../helpers/test-database.helper";

// The software-encoder decision depends on the detected hardware encoder; pin it so the test runs the same on any host.
mockModuleWithRealExports("@/integrations/ffmpeg/capabilities/ffmpeg.capabilities", {
	getEffectiveHwaccel: () => SOFTWARE_HWACCEL,
});

const { pluginHookBus } = await import("@/system/extensions/plugin.hooks");
const { SessionLifecycleService } = await import("@/modules/streaming/sessions/session-lifecycle.service");
const { applyBeforeStreamInit, runBeforeStreamInit } = await import("@/modules/streaming/sessions/stream-init.hooks");

const db = useTestDatabase();

const unsubscribers: Array<() => void> = [];

afterAll(() => {
	restoreModuleMocks();
});

afterEach(() => {
	for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
});

async function seedViewer(): Promise<void> {
	const client = db.client();
	await client.insert(schema.users).values({ id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true });
	await client.insert(schema.profiles).values({ id: "profile-1", userId: "user-1", name: "Default" });
}

/** A 5 Mbps h264 movie with a Polish and an English audio track and two external subtitles. */
async function seedMovieFile(): Promise<string> {
	const client = db.client();
	const mediaFileId = await insertMovieMediaFile(client, "/media/hook.mkv", "meta-hook");
	await client
		.update(schema.mediaFiles)
		.set({ duration: 1200, bitRate: 5_000_000, formatName: "matroska", isEnabled: true })
		.where(eq(schema.mediaFiles.id, mediaFileId));
	await client.insert(schema.mediaFileVideoStreams).values({
		mediaFileId,
		index: 0,
		isDefault: true,
		codecName: "h264",
		profile: "high",
		width: 1920,
		height: 1080,
		pixelFormat: "yuv420p",
		frameRate: "24/1",
	});
	await client.insert(schema.mediaFileAudioStreams).values([
		{ mediaFileId, index: 1, isDefault: true, codecName: "aac", channels: 2, language: "pol" },
		{ mediaFileId, index: 2, isDefault: false, codecName: "ac3", channels: 6, language: "eng" },
	]);
	await client.insert(schema.subtitles).values([
		{ id: "sub-pl", mediaFileId, language: "pol", format: "srt", type: "external", filePath: "/media/hook.pl.srt" },
		{ id: "sub-eng", mediaFileId, language: "eng", format: "srt", type: "external", filePath: "/media/hook.eng.srt" },
	]);

	return mediaFileId;
}

/** The runtime and the enqueue are the process boundary; the reservations are counted so a refusal can be shown to hold none. */
/** With a media file id, the runtime reports a live session for it, so a switch can run against the session created here. */
function createService(liveMediaFileId?: string) {
	const calls = { reserved: [] as string[], registered: [] as string[], published: [] as Array<Record<string, unknown>> };
	const contexts = new Map<string, ReturnType<SessionLifecycleRuntime["getSessionContext"]>>();
	const service = new SessionLifecycleService({
		enqueueStreamInit: (_data, enqueueOptions) => Promise.resolve({ operationId: enqueueOptions?.operationId ?? null }),
		runtime: {
			isProfileTerminatedRecently: () => null,
			reserveSession: (sessionId: string) => {
				calls.reserved.push(sessionId);

				return true;
			},
			tryReserveSoftwareTranscode: () => true,
			releaseSoftwareTranscode: () => undefined,
			listSessionsForProfile: () => [],
			explainCapacityLimit: () => ({ scope: "server" as const, limit: 2, active: 0 }),
			registerSession: (sessionId: string) => {
				calls.registered.push(sessionId);
			},
			prepareSession: () => Promise.resolve(),
			setSessionOperation: () => undefined,
			getSessionState: () => (liveMediaFileId ? { state: "active", generation: 1 } : undefined),
			getSessionPosition: () => 0,
			getSessionContext: (sessionId) => contexts.get(sessionId),
			setSessionContext: (sessionId, context) => {
				contexts.set(sessionId, context);
			},
			getSession: () => undefined,
			waitForPlaylist: async () => undefined,
			releaseSessionReservation: () => undefined,
			discardSession: () => Promise.resolve(),
			getActiveSessions: () => 0,
			getSessionAccess: () => (liveMediaFileId ? { mediaFileId: liveMediaFileId, profileId: "profile-1" } : undefined),
			releaseSession: () => Promise.resolve("released" as const),
			getTerminatedSession: () => undefined,
			scheduleGraceRelease: () => undefined,
		},
		publisher: (event) => calls.published.push(event as unknown as Record<string, unknown>),
		hasSessionStartedSubscribers: () => true,
		assertEnvironment: () => "/usr/bin/ffmpeg",
		authorizePlayback: () => Promise.resolve(),
		resolvePolicy: async () => unrestrictedPolicy(),
		resolveInputPath: (filePath) => Promise.resolve(filePath),
	});

	return { service, calls };
}

function registerHook(handler: PluginCandidateHook<"beforeStreamInit">): void {
	unsubscribers.push(pluginHookBus.register("stream-plugin", "beforeStreamInit", handler));
}

describe("beforeStreamInit hook on playback session start", () => {
	it("transcodes at the bitrate cap a hook sets on a file the client could remux", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		registerHook(({ candidate }) => ({ ...candidate, maxBitrate: 2000 }));
		const { service, calls } = createService();

		const session = await service.createPlaybackSession({ mediaFileId, maxBitrate: 8000 }, "profile-1", "hook-cap", { userId: "user-1" });

		expect(session.mode).toBe("transcode");
		expect(calls.published[0]).toMatchObject({ mode: "transcode", videoBitrateKbps: 2000 });
	});

	it("sets a bitrate cap when the client sent none", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		registerHook(({ candidate }) => ({ ...candidate, maxBitrate: 2000 }));
		const { service, calls } = createService();

		await service.createPlaybackSession({ mediaFileId }, "profile-1", "hook-cap-none", { userId: "user-1" });

		expect(calls.published[0]).toMatchObject({ mode: "transcode", videoBitrateKbps: 2000 });
	});

	it("re-encodes a file the client could remux when a hook asks for the transcode mode", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		registerHook(({ candidate }) => ({ ...candidate, mode: "transcode" }));
		const { service, calls } = createService();

		const session = await service.createPlaybackSession({ mediaFileId }, "profile-1", "hook-mode", { userId: "user-1" });

		expect(session.mode).toBe("transcode");
		expect(calls.published[0]).toMatchObject({ mode: "transcode" });
	});

	it("starts the audio track a hook selects", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		registerHook(({ candidate }) => ({ ...candidate, audioStreamIndex: 2 }));
		const { service } = createService();

		const session = await service.createPlaybackSession({ mediaFileId }, "profile-1", "hook-audio", { userId: "user-1" });

		expect(session.audioStreamIndex).toBe(2);
	});

	it("starts the subtitle a hook selects", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		registerHook(({ candidate }) => ({ ...candidate, subtitleId: "sub-eng" }));
		const { service } = createService();

		const session = await service.createPlaybackSession({ mediaFileId }, "profile-1", "hook-sub", { userId: "user-1" });

		expect(session.subtitleId).toBe("sub-eng");
	});
});

describe("beforeStreamInit hook refusals", () => {
	it("refuses a hook that moves a transcode back to direct-stream and reserves no slot", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		registerHook(({ candidate }) => ({ ...candidate, mode: "direct-stream" }));
		const { service, calls } = createService();

		await expect(
			service.createPlaybackSession({ mediaFileId, maxBitrate: 2000 }, "profile-1", "hook-back", { userId: "user-1" }),
		).rejects.toMatchObject({ category: "validation", code: "plugin.hook_candidate_invalid" });
		expect(calls.reserved).toEqual([]);
		expect(calls.registered).toEqual([]);
	});

	it("refuses a hook that raises the client's bitrate cap", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		registerHook(({ candidate }) => ({ ...candidate, maxBitrate: 8000 }));
		const { service, calls } = createService();

		await expect(
			service.createPlaybackSession({ mediaFileId, maxBitrate: 2000 }, "profile-1", "hook-raise", { userId: "user-1" }),
		).rejects.toMatchObject({ category: "validation", code: "plugin.hook_candidate_invalid" });
		expect(calls.registered).toEqual([]);
	});

	it("refuses an audio track the file does not have", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		registerHook(({ candidate }) => ({ ...candidate, audioStreamIndex: 99 }));
		const { service, calls } = createService();

		await expect(service.createPlaybackSession({ mediaFileId }, "profile-1", "hook-bad-audio", { userId: "user-1" })).rejects.toMatchObject(
			{
				category: "validation",
				code: "plugin.hook_candidate_invalid",
			},
		);
		expect(calls.registered).toEqual([]);
	});

	it("refuses a subtitle the file does not have", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		registerHook(({ candidate }) => ({ ...candidate, subtitleId: "sub-missing" }));
		const { service, calls } = createService();

		await expect(service.createPlaybackSession({ mediaFileId }, "profile-1", "hook-bad-sub", { userId: "user-1" })).rejects.toMatchObject({
			category: "validation",
			code: "plugin.hook_candidate_invalid",
		});
		expect(calls.registered).toEqual([]);
	});

	it("surfaces a hook rejection to the caller and reserves no slot", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		registerHook(() => {
			rejectPluginHook("outside allowed hours");
		});
		const { service, calls } = createService();

		await expect(service.createPlaybackSession({ mediaFileId }, "profile-1", "hook-rejected", { userId: "user-1" })).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.hook_rejected",
		});
		expect(calls.reserved).toEqual([]);
	});
});

describe("beforeStreamInit hook on stream switch", () => {
	it("starts a switched replacement in the transcode mode a hook asks for", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		const { service } = createService(mediaFileId);
		const started = await service.createPlaybackSession({ mediaFileId }, "profile-1", "switch-start", { userId: "user-1" });
		registerHook(({ candidate }) => ({ ...candidate, mode: "transcode" }));

		const switched = await service.switchPlaybackSession(started.sessionId, { subtitleId: "sub-eng" }, "profile-1", undefined, {
			userId: "user-1",
		});

		expect(switched.mode).toBe("transcode");
	});

	it("refuses a switch a hook rejects before it reserves a slot and keeps the live session", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		const { service, calls } = createService(mediaFileId);
		const started = await service.createPlaybackSession({ mediaFileId }, "profile-1", "switch-refused", { userId: "user-1" });
		const reservedBefore = calls.reserved.length;
		registerHook(() => {
			rejectPluginHook("switching is paused");
		});

		await expect(
			service.switchPlaybackSession(started.sessionId, { audioStreamIndex: 2 }, "profile-1", undefined, { userId: "user-1" }),
		).rejects.toMatchObject({ category: "forbidden", code: "plugin.hook_rejected" });
		expect(calls.reserved.slice(reservedBefore)).toEqual([]);
	});
});

describe("beforeStreamInit gate", () => {
	/** The selection and request a session starts from, plus a reselect that records each rebuild it is asked for. */
	function createApplyFixture() {
		const reselectCalls: Array<{ audioStreamIndex: number | undefined; subtitleId: string | null | undefined; forceTranscode: boolean }> =
			[];
		const initial = {
			file: {
				id: "file-1",
				audioStreams: [{ index: 1 }, { index: 2 }],
				subtitles: [{ id: "sub-pl" }, { id: "sub-eng" }],
			},
			decision: { mode: "direct-stream" as const, videoBitrateKbps: 5000 },
			audioStream: { index: 1 },
			subtitle: { id: "sub-pl" },
		};
		const reselect = (input: PlaybackSessionInput, options: { forceTranscode: boolean }) => {
			reselectCalls.push({
				audioStreamIndex: input.audioStreamIndex,
				subtitleId: input.subtitleId,
				forceTranscode: options.forceTranscode,
			});

			return Promise.resolve(initial);
		};

		return { initial, reselectCalls, reselect };
	}

	it("starts from the initial selection when no hook is registered", async () => {
		const { initial, reselectCalls, reselect } = createApplyFixture();

		const result = await applyBeforeStreamInit(
			initial,
			{ profileId: "profile-1", input: { maxBitrate: 8000, audioStreamIndex: 1, subtitleId: "sub-pl" } },
			reselect,
		);

		expect(result.selected.file.id).toBe("file-1");
		expect(result.selected.decision.mode).toBe("direct-stream");
		expect(result.selected.audioStream?.index).toBe(1);
		expect(result.selected.subtitle?.id).toBe("sub-pl");
		expect(result.input.maxBitrate).toBe(8000);
		expect(result.input.audioStreamIndex).toBe(1);
		expect(result.input.subtitleId).toBe("sub-pl");
		expect(reselectCalls).toEqual([]);
	});

	it("starts from the initial selection when a hook returns undefined", async () => {
		registerHook(() => undefined);
		const { initial, reselectCalls, reselect } = createApplyFixture();

		const result = await applyBeforeStreamInit(
			initial,
			{ profileId: "profile-1", input: { maxBitrate: 8000, audioStreamIndex: 1, subtitleId: "sub-pl" } },
			reselect,
		);

		expect(result.selected.file.id).toBe("file-1");
		expect(result.selected.decision.mode).toBe("direct-stream");
		expect(result.selected.audioStream?.index).toBe(1);
		expect(result.selected.subtitle?.id).toBe("sub-pl");
		expect(result.input.maxBitrate).toBe(8000);
		expect(result.input.audioStreamIndex).toBe(1);
		expect(result.input.subtitleId).toBe("sub-pl");
		expect(reselectCalls).toEqual([]);
	});

	it("returns the original candidate when no hook is registered", async () => {
		const candidate = await runBeforeStreamInit(
			{ profileId: "profile-1", mediaFileId: "file-1", mode: "direct-stream", maxBitrate: 8000, audioStreamIndex: 1, subtitleId: "sub-pl" },
			{ audioStreamIndexes: [1, 2], subtitleIds: ["sub-pl", "sub-eng"] },
		);

		expect(candidate).toEqual({
			profileId: "profile-1",
			mediaFileId: "file-1",
			mode: "direct-stream",
			maxBitrate: 8000,
			audioStreamIndex: 1,
			subtitleId: "sub-pl",
		});
	});
});
