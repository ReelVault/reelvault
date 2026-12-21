import { afterAll, afterEach, describe, expect, test } from "bun:test";

import type { CreatePlaybackSession } from "@reelvault/sdk/common";
import { spawn } from "bun";
import { eq } from "drizzle-orm";

import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { SOFTWARE_HWACCEL } from "@/integrations/ffmpeg/capabilities/hwaccel.utils";
import type { NetworkQualityProfile } from "@/modules/streaming/decisions/quality-profile.resolver";
import { SessionReservationTracker } from "@/modules/streaming/runtime/session-state/session-reservation.tracker";
import { SessionStore } from "@/modules/streaming/runtime/session-state/session.store";
import type { SessionLifecycleRuntime } from "@/modules/streaming/sessions/session-lifecycle.service";
import { unrestrictedPolicy } from "@/services/users/profiles/profile-policy.service";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { type ServiceDependencies, SessionLifecycleService } from "./session-lifecycle.service";
import type { PlaybackSwitchRequest } from "./session-switch.resolver";

mockModuleWithRealExports("@/integrations/ffmpeg/capabilities/ffmpeg.capabilities", {
	getEffectiveHwaccel: () => SOFTWARE_HWACCEL,
});

afterAll(() => restoreModuleMocks());

const db = useTestDatabase();

afterEach(() => systemSettingsStore.clearRuntimeValues());

async function seed(): Promise<{ mediaFileId: string }> {
	const client = db.client();
	await client.insert(schema.users).values({ id: "user-1", name: "Viewer", email: "switch@example.com", emailVerified: true });
	await client.insert(schema.profiles).values({ id: "profile-1", userId: "user-1", name: "Default" });
	const mediaFileId = await insertMovieMediaFile(client, "/media/switch.mkv", "meta-switch");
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
		{ id: "sub-pl", mediaFileId, language: "pol", format: "srt", type: "external", filePath: "/media/switch.pl.srt" },
		{ id: "sub-eng", mediaFileId, language: "eng", format: "srt", type: "external", filePath: "/media/switch.eng.srt" },
	]);

	return { mediaFileId };
}

interface SwitchOptions {
	ended?: boolean;
	state?: "creating" | "active" | "ending";
	position?: number;
	playlistFails?: boolean;
	reserveResults?: boolean[];
	profileSessions?: Array<{ sessionId: string; mediaFileId: string }>;
	serverCap?: number;
	perUserCap?: number;
}

function createService(mediaFileId: string, options: SwitchOptions = {}) {
	const calls = {
		reserved: [] as string[],
		registered: [] as string[],
		prepared: [] as string[],
		enqueued: [] as Array<{ sessionId: string; startTime: number | undefined; excludeSessionId: string | undefined }>,
		waited: [] as string[],
		released: [] as Array<{ sessionId: string; reason: string }>,
		releasedReservations: [] as string[],
		scheduled: [] as Array<{ sessionId: string; delayMs: number }>,
		published: [] as Array<{ sessionId: string; userId: string | undefined }>,
	};
	const scheduledReleases = new Map<string, () => Promise<unknown>>();
	const contexts = new Map<string, ReturnType<SessionLifecycleRuntime["getSessionContext"]>>();
	const reserveQueue = options.reserveResults ? [...options.reserveResults] : undefined;
	const profileSessions = options.profileSessions ?? [];
	const sessionStore = options.serverCap === undefined ? undefined : new SessionStore();
	const reservations =
		sessionStore && options.serverCap !== undefined
			? new SessionReservationTracker(
					sessionStore,
					options.serverCap,
					options.perUserCap === undefined ? undefined : () => options.perUserCap,
				)
			: undefined;
	const fakeProcess = sessionStore ? spawn(["true"]) : undefined;

	const runtime: SessionLifecycleRuntime = {
		isProfileTerminatedRecently: () => null,
		getActiveSessions: () => 0,
		getSessionAccess: () => ({ mediaFileId, profileId: "profile-1" }),
		getSessionState: () => (options.ended ? undefined : { state: options.state ?? "active", generation: 1 }),
		getSessionPosition: () => options.position ?? 120,
		getSessionContext: (sessionId) => contexts.get(sessionId),
		setSessionContext: (sessionId, context) => {
			contexts.set(sessionId, context);
		},
		getSession: () => undefined,
		waitForPlaylist: (sessionId) => {
			calls.waited.push(sessionId);

			return options.playlistFails ? Promise.reject(new Error("playlist never arrived")) : Promise.resolve();
		},
		releaseSession: (sessionId, reason) => {
			calls.released.push({ sessionId, reason });

			return Promise.resolve("released" as const);
		},
		listSessionsForProfile: () => profileSessions,
		getTerminatedSession: () => undefined,
		reserveSession: (sessionId, userId, excludeSessionId) => {
			calls.reserved.push(sessionId);

			if (reservations) return reservations.reserve(sessionId, userId, excludeSessionId);

			return reserveQueue?.shift() ?? true;
		},
		tryReserveSoftwareTranscode: () => true,
		releaseSoftwareTranscode: () => undefined,
		explainCapacityLimit: () => ({ scope: "server" as const, limit: 2, active: 2 }),
		registerSession: (sessionId, data) => {
			calls.registered.push(sessionId);
			if (sessionStore && fakeProcess) {
				sessionStore.register({ ...data, id: sessionId, tempDir: `/tmp/reelvault-switch/${sessionId}` });
				sessionStore.attachProcess(sessionId, fakeProcess, 0);
				reservations?.markStarted(sessionId);
			}
		},
		prepareSession: (sessionId) => {
			calls.prepared.push(sessionId);

			return Promise.resolve();
		},
		setSessionOperation: () => undefined,
		releaseSessionReservation: (sessionId) => {
			calls.releasedReservations.push(sessionId);
		},
		discardSession: () => Promise.resolve(),
		scheduleGraceRelease: (sessionId, delayMs, release) => {
			calls.scheduled.push({ sessionId, delayMs });
			scheduledReleases.set(sessionId, release);
		},
	};

	const dependencies: ServiceDependencies = {
		enqueueStreamInit: (data) => {
			calls.enqueued.push({ sessionId: data.sessionId, startTime: data.startTime, excludeSessionId: data.excludeSessionId });

			return Promise.resolve({ operationId: `op-${data.sessionId}` });
		},
		runtime,
		publisher: (event) => {
			calls.published.push({ sessionId: event.sessionId, userId: event.userId });
		},
		hasSessionStartedSubscribers: () => true,
		assertEnvironment: () => "/usr/bin/ffmpeg",
		authorizePlayback: () => Promise.resolve(),
		resolvePolicy: async () => unrestrictedPolicy(),
		resolveInputPath: (filePath) => Promise.resolve(filePath),
	};

	return { service: new SessionLifecycleService(dependencies), calls, scheduledReleases, contexts, profileSessions, reserveQueue };
}

const createBody: CreatePlaybackSession = {
	mediaFileId: "",
	videoCodecs: ["h264"],
	audioCodecs: ["aac"],
	// Watching an English track with Polish subtitles gives the session a pinned
	// subtitle the switch can then change.
	audioStreamIndex: 2,
	subtitleLanguage: "pol",
};

async function startSession(mediaFileId: string, service: SessionLifecycleService, network?: NetworkQualityProfile): Promise<string> {
	const session = await service.createPlaybackSession({ ...createBody, mediaFileId }, "profile-1", "create-key", {
		userId: "user-1",
		network,
	});

	return session.sessionId;
}

function switchRequest(overrides: PlaybackSwitchRequest = {}): PlaybackSwitchRequest {
	return { ...overrides };
}

describe("session switch service", () => {
	test("a switched session keeps the auth session id of the session it replaces", async () => {
		const { mediaFileId } = await seed();
		const { service, contexts } = createService(mediaFileId);
		const created = await service.createPlaybackSession({ ...createBody, mediaFileId }, "profile-1", "create-key-auth", {
			userId: "user-1",
			authSessionId: "auth-session-7",
		});

		const result = await service.switchPlaybackSession(created.sessionId, switchRequest({ maxBitrateKbps: 900 }), "profile-1");

		expect(contexts.get(result.sessionId)?.authSessionId).toBe("auth-session-7");
	});

	test("a switched session keeps the API key of the session it replaces", async () => {
		const { mediaFileId } = await seed();
		const { service, contexts } = createService(mediaFileId);
		const created = await service.createPlaybackSession({ ...createBody, mediaFileId }, "profile-1", "create-key-api", {
			userId: "user-1",
			apiKeyId: "key-7",
		});
		expect(contexts.get(created.sessionId)?.apiKeyId).toBe("key-7");

		const result = await service.switchPlaybackSession(created.sessionId, switchRequest({ maxBitrateKbps: 900 }), "profile-1");

		expect(contexts.get(result.sessionId)?.apiKeyId).toBe("key-7");
	});

	test("quality switch returns a replacement at the same position after reserving the new slot", async () => {
		const { mediaFileId } = await seed();
		const { service, calls, scheduledReleases } = createService(mediaFileId);
		const oldId = await startSession(mediaFileId, service);

		const result = await service.switchPlaybackSession(oldId, switchRequest({ maxBitrateKbps: 900 }), "profile-1");

		expect(result.sessionId).not.toBe(oldId);
		expect(result.replacedSessionId).toBe(oldId);
		expect(result.positionSeconds).toBe(120);
		expect(result.playlistUrl).toBe(`/v1/playback-sessions/${result.sessionId}/playlist`);
		expect(result.mode).toBe("transcode");
		expect(calls.enqueued.at(-1)).toEqual({ sessionId: result.sessionId, startTime: 120, excludeSessionId: oldId });
		expect(calls.reserved).toContain(result.sessionId);
		expect(calls.waited).toEqual([result.sessionId]);
		expect(calls.scheduled).toHaveLength(1);
		expect(calls.scheduled[0]?.sessionId).toBe(oldId);
		expect(calls.scheduled[0]?.delayMs).toBe(2_000);
		expect(calls.released).toEqual([]);
		expect(result.queue).toEqual({ position: 1, total: 1 });

		await scheduledReleases.get(oldId)?.();
		expect(calls.released).toEqual([{ sessionId: oldId, reason: "superseded-by-switch" }]);
	});

	test("a LAN hint on a WAN session switch does not lift the WAN bitrate cap", async () => {
		const { mediaFileId } = await seed();
		const { service } = createService(mediaFileId);
		systemSettingsStore.setRuntimeValue("stream.wanQualityProfileKbps", 2500);
		systemSettingsStore.setRuntimeValue("stream.lanQualityProfileKbps", 8000);
		const oldId = await startSession(mediaFileId, service, "wan");

		const result = await service.switchPlaybackSession(oldId, switchRequest({ qualityProfile: "lan", audioStreamIndex: 1 }), "profile-1");

		expect(result.mode).toBe("transcode");
		expect(result.reasons.video.code).toBe("video.quality_profile_downgrade");
		expect(result.reasons.video.params?.profile).toBe("wan");
		expect(result.reasons.video.params?.limitKbps).toBe(2500);
	});

	test("audio switch selects the requested track and its new decision", async () => {
		const { mediaFileId } = await seed();
		const { service } = createService(mediaFileId);
		const oldId = await startSession(mediaFileId, service);

		const result = await service.switchPlaybackSession(oldId, switchRequest({ audioStreamIndex: 1 }), "profile-1");

		expect(result.audioStreamIndex).toBe(1);
		expect(result.reasons.audio.code).toBe("audio.copy");
	});

	test("subtitle switch pins a track and a null id turns subtitles off", async () => {
		const { mediaFileId } = await seed();
		const { service, scheduledReleases } = createService(mediaFileId);
		const oldId = await startSession(mediaFileId, service);

		const pinned = await service.switchPlaybackSession(oldId, switchRequest({ subtitleId: "sub-eng" }), "profile-1");
		expect(pinned.subtitleId).toBe("sub-eng");
		expect(pinned.subtitleType).toBe("external");

		const unpinned = await service.switchPlaybackSession(pinned.sessionId, switchRequest({ subtitleId: null }), "profile-1");
		expect(unpinned.subtitleId).toBeNull();
		expect(unpinned.subtitlesEnabled).toBe(false);
		await scheduledReleases.get(pinned.sessionId)?.();
	});

	test("preserves the viewer identity while replacing the session", async () => {
		const { mediaFileId } = await seed();
		const { service, calls } = createService(mediaFileId);
		const oldId = await startSession(mediaFileId, service);

		const result = await service.switchPlaybackSession(oldId, switchRequest({ maxBitrateKbps: 900 }), "profile-1", undefined, {
			userId: "other-user",
		});

		// The old session's saved user wins over a caller that merely presents a profile.
		expect(calls.published.at(-1)).toEqual({ sessionId: result.sessionId, userId: "user-1" });
	});
});

describe("switch at the session capacity", () => {
	test("replaces the profile's own session at the per-user cap", async () => {
		const { mediaFileId } = await seed();
		const { service } = createService(mediaFileId, { serverCap: 10, perUserCap: 1 });
		const oldId = await startSession(mediaFileId, service);

		const result = await service.switchPlaybackSession(oldId, switchRequest({ maxBitrateKbps: 900 }), "profile-1", undefined, {
			userId: "user-1",
		});

		expect(result.replacedSessionId).toBe(oldId);
		expect(result.sessionId).not.toBe(oldId);
	});

	test("a server-cap switch replaces the profile's session and exempts its slot for the worker", async () => {
		const { mediaFileId } = await seed();
		const { service, calls } = createService(mediaFileId, { serverCap: 1 });
		const oldId = await startSession(mediaFileId, service);

		const result = await service.switchPlaybackSession(oldId, switchRequest({ maxBitrateKbps: 900 }), "profile-1", undefined, {
			userId: "user-1",
		});

		expect(result.replacedSessionId).toBe(oldId);
		expect(result.sessionId).not.toBe(oldId);
		// The worker must know which session the replacement supersedes, or its
		// first process start is refused by the server cap again.
		expect(calls.enqueued.at(-1)?.excludeSessionId).toBe(oldId);
	});
});

describe("switch ordering and failure safety", () => {
	test("a same-title reclaim never takes the session being switched", async () => {
		const { mediaFileId } = await seed();
		const { service, calls, profileSessions, reserveQueue } = createService(mediaFileId, { reserveResults: [true] });
		const oldId = await startSession(mediaFileId, service);
		reserveQueue?.push(false, true);
		profileSessions.push({ sessionId: oldId, mediaFileId }, { sessionId: "other-session", mediaFileId });
		await service.switchPlaybackSession(oldId, switchRequest({ maxBitrateKbps: 900 }), "profile-1");

		expect(calls.released).toEqual([{ sessionId: "other-session", reason: "superseded-by-same-title" }]);
	});

	test("a playlist failure releases the replacement and keeps the old session", async () => {
		const { mediaFileId } = await seed();
		const { service, calls } = createService(mediaFileId, { playlistFails: true });
		const oldId = await startSession(mediaFileId, service);

		await expect(service.switchPlaybackSession(oldId, switchRequest({ maxBitrateKbps: 900 }), "profile-1")).rejects.toMatchObject({
			category: "internal",
		});

		expect(calls.scheduled).toEqual([]);
		expect(calls.released).toHaveLength(1);
		expect(calls.released[0]?.sessionId).not.toBe(oldId);
		expect(calls.released[0]?.reason).toBe("switch_failed");
		expect(calls.releasedReservations).not.toContain(oldId);
	});
});

describe("switch guards and idempotency", () => {
	test("the feature flag refuses a switch without touching any stream", async () => {
		const { mediaFileId } = await seed();
		const { service, calls } = createService(mediaFileId);
		const oldId = await startSession(mediaFileId, service);
		systemSettingsStore.setRuntimeValue("playback.liveSwitchEnabled", false);

		await expect(service.switchPlaybackSession(oldId, switchRequest({ maxBitrateKbps: 900 }), "profile-1")).rejects.toMatchObject({
			category: "forbidden",
			code: "stream.live_switch_disabled",
			params: { key: "playback.liveSwitchEnabled" },
		});
		expect(calls.reserved).toEqual([oldId]);
	});

	test("repeating an identical switch returns the same replacement session", async () => {
		const { mediaFileId } = await seed();
		const { service, calls } = createService(mediaFileId);
		const oldId = await startSession(mediaFileId, service);
		const request = switchRequest({ maxBitrateKbps: 900 });

		const first = await service.switchPlaybackSession(oldId, request, "profile-1");
		const second = await service.switchPlaybackSession(oldId, request, "profile-1");

		expect(second.sessionId).toBe(first.sessionId);
		expect(calls.enqueued.filter((entry) => entry.sessionId === first.sessionId)).toHaveLength(1);
	});

	test("an unchanged decision is refused as a no-op", async () => {
		const { mediaFileId } = await seed();
		const { service, calls } = createService(mediaFileId);
		const oldId = await startSession(mediaFileId, service);

		await expect(
			service.switchPlaybackSession(oldId, switchRequest({ audioStreamIndex: 2, subtitleId: "sub-pl" }), "profile-1"),
		).rejects.toMatchObject({ category: "conflict", code: "stream.switch_noop" });
		expect(calls.reserved).toEqual([oldId]);
	});

	test("ended and non-active sessions have stable errors", async () => {
		const { mediaFileId } = await seed();
		const ended = createService(mediaFileId, { ended: true });
		await expect(ended.service.switchPlaybackSession("gone", switchRequest({ maxBitrateKbps: 900 }), "profile-1")).rejects.toMatchObject({
			category: "not_found",
			code: "stream.session_not_found",
		});

		const creating = createService(mediaFileId, { state: "creating" });
		await startSession(mediaFileId, creating.service);
		await expect(creating.service.switchPlaybackSession("old", switchRequest({ maxBitrateKbps: 900 }), "profile-1")).rejects.toMatchObject({
			category: "conflict",
			code: "stream.session_not_active",
		});
	});

	test("unknown audio and subtitle tracks are refused before a slot is reserved", async () => {
		const { mediaFileId } = await seed();
		const { service, calls } = createService(mediaFileId);
		const oldId = await startSession(mediaFileId, service);

		await expect(service.switchPlaybackSession(oldId, switchRequest({ audioStreamIndex: 99 }), "profile-1")).rejects.toMatchObject({
			code: "stream.track_unsupported",
			params: { kind: "audio", id: 99 },
		});
		await expect(service.switchPlaybackSession(oldId, switchRequest({ subtitleId: "missing" }), "profile-1")).rejects.toMatchObject({
			code: "stream.track_unsupported",
			params: { kind: "subtitle", id: "missing" },
		});
		expect(calls.reserved).toEqual([oldId]);
	});
});
