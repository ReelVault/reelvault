import { afterAll, afterEach, describe, expect, test } from "bun:test";

import type { CreatePlaybackSession } from "@reelvault/sdk/common";
import { eq } from "drizzle-orm";

import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { SOFTWARE_HWACCEL } from "@/integrations/ffmpeg/capabilities/hwaccel.utils";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { SeriesPreferencesService } from "@/services/playback/preferences/series-preferences.service";
import { unrestrictedPolicy } from "@/services/users/profiles/profile-policy.service";
import { pluginPlaybackBus } from "@/system/extensions/plugin.playback";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { insertEpisodes, insertLibraries, insertMediaFiles, insertMetadata, insertSeasons } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { type ServiceDependencies, SessionLifecycleService } from "./session-lifecycle.service";

// The software-transcode cap only applies when no hardware encoder is
// available. The real capabilities are probed once per process, so without
// this pin the test would depend on the host's GPU and on whether another
// test file initialized them first.
mockModuleWithRealExports("@/integrations/ffmpeg/capabilities/ffmpeg.capabilities", {
	getEffectiveHwaccel: () => SOFTWARE_HWACCEL,
});

afterAll(() => {
	restoreModuleMocks();
});

const db = useTestDatabase();

afterEach(() => systemSettingsStore.clearRuntimeValues());

async function seedViewer(): Promise<void> {
	const client = db.client();
	await client.insert(schema.users).values({ id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true });
	await client.insert(schema.profiles).values({ id: "profile-1", userId: "user-1", name: "Default" });
}

/** A movie file with a video stream, two audio tracks and two external subtitles, read back through the real repositories. */
async function seedMovieFile(options: { metadataId?: string; filePath?: string; enabled?: boolean } = {}): Promise<string> {
	const client = db.client();
	const mediaFileId = await insertMovieMediaFile(client, options.filePath ?? "/media/f.mkv", options.metadataId ?? "meta-1");
	await client
		.update(schema.mediaFiles)
		.set({ duration: 1200, bitRate: 5_000_000, formatName: "matroska", isEnabled: options.enabled ?? true })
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
		{ id: "sub-pl", mediaFileId, language: "pol", format: "srt", type: "external", filePath: "/media/f.pl.srt" },
		{ id: "sub-eng", mediaFileId, language: "eng", format: "srt", type: "external", filePath: "/media/f.eng.srt" },
	]);

	return mediaFileId;
}

/** A second file of the same title, the way another version of the movie is stored. */
async function seedOtherVersion(metadataId: string, filePath: string): Promise<string> {
	const client = db.client();
	const [sibling] = await client
		.select({ libraryId: schema.mediaFiles.libraryId, movieId: schema.mediaFiles.movieId })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.metadataId, metadataId))
		.limit(1);
	if (!sibling) throw new Error(`No media file for metadata ${metadataId}`);
	const [inserted] = await client
		.insert(schema.mediaFiles)
		.values({ libraryId: sibling.libraryId, metadataId, movieId: sibling.movieId, filePath, fileName: filePath.slice(1) })
		.returning({ id: schema.mediaFiles.id });
	if (!inserted) throw new Error("Expected the other version to be inserted");

	return inserted.id;
}

/** A three-episode series: the first file is the one a session starts from. */
async function seedSeriesFiles(): Promise<void> {
	const client = db.client();
	await insertLibraries(client, { id: "lib-tv", name: "TV", type: "tv_shows" });
	await insertMetadata(client, { id: "show-queue", stableKey: "show-queue", title: "Show", type: "tv_show", releaseDate: "2026-01-01" });
	await insertSeasons(client, { id: "season-queue", stableKey: "season-queue", metadataId: "show-queue", seasonNumber: 1 });
	await insertEpisodes(client, [
		{ id: "queue-e1", stableKey: "queue-e1", seasonId: "season-queue", episodeNumber: 1 },
		{ id: "queue-e2", stableKey: "queue-e2", seasonId: "season-queue", episodeNumber: 2 },
		{ id: "queue-e3", stableKey: "queue-e3", seasonId: "season-queue", episodeNumber: 3 },
	]);
	await insertMediaFiles(client, [
		{ id: "queue-mf1", libraryId: "lib-tv", metadataId: "show-queue", episodeId: "queue-e1", filePath: "/tv/e1.mkv", fileName: "e1.mkv" },
		{ id: "queue-mf2", libraryId: "lib-tv", metadataId: "show-queue", episodeId: "queue-e2", filePath: "/tv/e2.mkv", fileName: "e2.mkv" },
		{ id: "queue-mf3", libraryId: "lib-tv", metadataId: "show-queue", episodeId: "queue-e3", filePath: "/tv/e3.mkv", fileName: "e3.mkv" },
	]);
}

/**
 * The runtime owns the live ffmpeg processes and the session capacity, and the enqueue, plugin
 * publish and ffmpeg-availability checks cross the process boundary. Those are the seams here.
 */
function createService(
	options: {
		enqueueFails?: boolean;
		reserveFails?: boolean;
		terminatedByAdmin?: boolean;
		reserveResults?: boolean[];
		profileSessions?: Array<{ sessionId: string; mediaFileId: string }>;
		softwareTranscodeLimitReached?: boolean;
		blockPlayback?: boolean;
		sessionStartedSubscribers?: boolean;
		rejectInputPath?: boolean;
	} = {},
) {
	const calls = {
		registered: [] as string[],
		prepared: [] as string[],
		setOperations: [] as string[],
		releasedReservations: [] as string[],
		releasedSessions: [] as string[],
		discarded: [] as string[],
		published: [] as unknown[],
		contexts: [] as Array<{ sessionId: string; userId: string | undefined; authSessionId: string | undefined }>,
	};

	const dependencies: ServiceDependencies = {
		enqueueStreamInit: (_data, enqueueOptions) => {
			if (options.enqueueFails) throw new Error("enqueue failed");

			return Promise.resolve({ operationId: enqueueOptions?.operationId ?? null });
		},
		runtime: {
			isProfileTerminatedRecently: () => (options.terminatedByAdmin ? { reason: "admin-stop" } : null),
			reserveSession: () => (options.reserveResults ? (options.reserveResults.shift() ?? true) : !options.reserveFails),
			tryReserveSoftwareTranscode: () => options.softwareTranscodeLimitReached !== true,
			releaseSoftwareTranscode: () => {
				// The mock never counts transcodes.
			},
			listSessionsForProfile: () => options.profileSessions ?? [],
			explainCapacityLimit: () => ({ scope: "server" as const, limit: 2, active: 2 }),
			registerSession: (sessionId: string) => {
				calls.registered.push(sessionId);
			},
			prepareSession: (sessionId: string) => {
				calls.prepared.push(sessionId);

				return Promise.resolve();
			},
			setSessionOperation: (_sessionId: string, operationId: string) => {
				calls.setOperations.push(operationId);
			},
			getSessionState: () => undefined,
			getSessionPosition: () => 0,
			getSessionContext: () => undefined,
			setSessionContext: (sessionId, context) => {
				calls.contexts.push({ sessionId, userId: context.userId, authSessionId: context.authSessionId });
			},
			getSession: () => undefined,
			waitForPlaylist: async () => undefined,
			releaseSessionReservation: (sessionId: string) => {
				calls.releasedReservations.push(sessionId);
			},
			discardSession: (sessionId: string) => {
				calls.discarded.push(sessionId);

				return Promise.resolve();
			},
			getActiveSessions: () => 0,
			getSessionAccess: () => undefined,
			releaseSession: (sessionId: string) => {
				calls.releasedSessions.push(sessionId);

				return Promise.resolve("released" as const);
			},
			getTerminatedSession: () => undefined,
			scheduleGraceRelease: () => undefined,
		},
		publisher: (event) => calls.published.push(event),
		hasSessionStartedSubscribers: () => options.sessionStartedSubscribers ?? true,
		assertEnvironment: () => "/usr/bin/ffmpeg",
		// A blocked profile must be refused here; if the plugin runs first, its
		// distinct code surfaces and the playback-block assertion fails.
		authorizePlayback: options.blockPlayback
			? () => Promise.reject(new Error("plugin authorization must not run for a blocked profile"))
			: (authorization) => pluginPlaybackBus.authorize(authorization),
		resolvePolicy: async () => ({ ...unrestrictedPolicy(), blockPlayback: options.blockPlayback === true }),
		resolveInputPath: (filePath) => Promise.resolve(options.rejectInputPath ? undefined : filePath),
	};

	return { service: new SessionLifecycleService(dependencies), calls };
}

const body: CreatePlaybackSession = { mediaFileId: "file-1" };

describe("session lifecycle media path confinement", () => {
	test("refuses to start a stream when the stored media path escapes its active library", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		const { service, calls } = createService({ rejectInputPath: true });

		await expect(service.createPlaybackSession({ mediaFileId }, "profile-1", "idem-escape", { userId: "user-1" })).rejects.toMatchObject({
			category: "not_found",
			code: "media_file.missing",
		});
		expect(calls.registered).toEqual([]);
		expect(calls.published).toEqual([]);
	});
});

describe("session lifecycle service", () => {
	test("creates a session: reserves, prepares, enqueues and publishes", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		const { service, calls } = createService();

		const session = await service.createPlaybackSession({ mediaFileId }, "profile-1", "idem-1", { userId: "user-1" });

		const operations = await db.client().select({ id: schema.workerOperations.id }).from(schema.workerOperations);
		expect(operations.map((row) => row.id)).toEqual([session.operationId]);
		expect(calls.registered).toEqual([session.sessionId]);
		expect(calls.prepared).toEqual([session.sessionId]);
		expect(calls.setOperations).toEqual([session.operationId]);
		expect(calls.published).toHaveLength(1);
		expect(calls.published[0]).toMatchObject({ sessionId: session.sessionId, mediaFileId, mode: session.mode });
	});

	test("reports the resolved segment modes on the created session", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		systemSettingsStore.setRuntimeValue("markers.segmentMode.preview", "never");

		const { service } = createService();
		const session = await service.createPlaybackSession({ mediaFileId }, "profile-1", "idem-segments", { userId: "user-1" });

		expect(session.segmentModes).toMatchObject({ intro: "ask", preview: "never" });
	});

	test("remuxes a source under the client's bitrate cap and reports the source bitrate for the session", async () => {
		await seedViewer();
		// The seeded file is a 5 Mbps h264/aac Matroska.
		const mediaFileId = await seedMovieFile();
		const { service, calls } = createService();

		const session = await service.createPlaybackSession({ mediaFileId, maxBitrate: 8000 }, "profile-1", "idem-cap", { userId: "user-1" });

		expect(session.mode).toBe("direct-stream");
		expect(calls.published[0]).toMatchObject({ mode: "direct-stream", videoBitrateKbps: 5000 });
	});

	test("rolls back reservation and operation when enqueueing fails", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		const { service, calls } = createService({ enqueueFails: true });

		// A plain Error is wrapped by safeExecute into an InternalError.
		await expect(service.createPlaybackSession({ mediaFileId }, "profile-1", "idem-2")).rejects.toMatchObject({ category: "internal" });

		const operations = await db.client().select({ id: schema.workerOperations.id }).from(schema.workerOperations);
		expect(operations).toEqual([]);
		expect(calls.releasedReservations).toHaveLength(1);
		expect(calls.discarded).toEqual(calls.releasedReservations);
	});

	test("rejects with a stable 409 conflict when the concurrent session limit is reached", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		const { service, calls } = createService({ reserveFails: true });

		await expect(service.createPlaybackSession({ mediaFileId }, "profile-1", "idem-3")).rejects.toMatchObject({
			code: "stream.limit_reached",
			category: "conflict",
			params: { scope: "server", limit: 2 },
		});

		expect(calls.registered).toEqual([]);
	});

	test("refuses another software transcode once the capacity cap is reached", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		const { service, calls } = createService({ softwareTranscodeLimitReached: true });

		await expect(service.createPlaybackSession({ mediaFileId, videoCodecs: ["vp9"] }, "profile-1", "idem-transcode")).rejects.toMatchObject(
			{
				category: "conflict",
				code: "stream.transcode_limit_reached",
			},
		);
		expect(calls.registered).toEqual([]);
	});

	test("rejects a disabled media file", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile({ enabled: false });
		const { service } = createService();

		await expect(service.createPlaybackSession({ mediaFileId }, "profile-1", "idem-4")).rejects.toMatchObject({
			category: "forbidden",
			code: "media_file.disabled",
		});
	});

	test("rejects right after an admin termination", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		const { service } = createService({ terminatedByAdmin: true });

		await expect(service.createPlaybackSession({ mediaFileId }, "profile-1", "idem-5")).rejects.toMatchObject({
			category: "forbidden",
			code: "stream.session_terminated",
		});
	});

	test("requires an active profile", async () => {
		const { service } = createService();

		await expect(service.createPlaybackSession(body, undefined, "idem-6")).rejects.toMatchObject({
			code: "auth.profile_required",
			category: "unauthorized",
		});
	});
});

describe("session lifecycle auth context", () => {
	test("stores the auth session id on the created session's context", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		const { service, calls } = createService();

		const session = await service.createPlaybackSession({ mediaFileId }, "profile-1", "idem-auth-context", {
			userId: "user-1",
			authSessionId: "auth-session-9",
		});

		expect(calls.contexts.at(-1)).toEqual({ sessionId: session.sessionId, userId: "user-1", authSessionId: "auth-session-9" });
	});
});

describe("session lifecycle started publishing", () => {
	test("creates the session without publishing lifecycle started when no plugin subscribes", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		const { service, calls } = createService({ sessionStartedSubscribers: false });

		const session = await service.createPlaybackSession({ mediaFileId }, "profile-1", "idem-no-subscribers", { userId: "user-1" });

		expect(calls.published).toEqual([]);
		expect(calls.registered).toEqual([session.sessionId]);
		expect(session.mode).toBe("direct-stream");
	});
});

describe("session lifecycle timing settings", () => {
	test("uses the configured retry-after when the session limit is reached", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		systemSettingsStore.setRuntimeValue("stream.sessionLimitRetryAfterSeconds", 45);
		const { service } = createService({ reserveFails: true });

		await expect(service.createPlaybackSession({ mediaFileId }, "profile-1", "idem-retry")).rejects.toMatchObject({
			code: "stream.limit_reached",
			params: { retryAfterSeconds: 45 },
		});
	});
});

describe("session lifecycle authorization", () => {
	afterEach(() => pluginPlaybackBus.offPlugin("org.example.guard"));

	test("a plugin denial blocks session creation before a slot is reserved", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		pluginPlaybackBus.register("org.example.guard", {
			authorize: async () => ({ allowed: false, code: "region_blocked" }),
			terminate: async () => true,
		});
		const { service, calls } = createService();

		await expect(service.createPlaybackSession({ mediaFileId }, "profile-1", "idem-denied", { userId: "user-1" })).rejects.toMatchObject({
			category: "forbidden",
			code: "stream.plugin_denied",
			params: { pluginId: "org.example.guard", reason: "region_blocked" },
		});
		expect(calls.registered).toEqual([]);
		expect(calls.prepared).toEqual([]);
		const operations = await db.client().select({ id: schema.workerOperations.id }).from(schema.workerOperations);
		expect(operations).toEqual([]);
	});

	test("an allowing plugin lets the session be created", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		const received: Array<{ sessionId: string; mediaFileId: string; profileId: string; userId: string }> = [];
		pluginPlaybackBus.register("org.example.guard", {
			authorize: (context) => {
				received.push(context);

				return Promise.resolve({ allowed: true });
			},
			terminate: async () => true,
		});
		const { service, calls } = createService();

		const session = await service.createPlaybackSession({ mediaFileId }, "profile-1", "idem-allowed", { userId: "user-1" });

		expect(calls.registered).toEqual([session.sessionId]);
		expect(received).toEqual([{ sessionId: session.sessionId, mediaFileId, profileId: "profile-1", userId: "user-1" }]);
	});

	test("a blocked profile refuses before the plugin and before any slot is reserved", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		const { service, calls } = createService({ blockPlayback: true });

		await expect(service.createPlaybackSession({ mediaFileId }, "profile-1", "idem-blocked", { userId: "user-1" })).rejects.toMatchObject({
			category: "forbidden",
			code: "profile.playback_blocked",
		});
		expect(calls.registered).toEqual([]);
		expect(calls.prepared).toEqual([]);
		expect(calls.releasedReservations).toEqual([]);
		const operations = await db.client().select({ id: schema.workerOperations.id }).from(schema.workerOperations);
		expect(operations).toEqual([]);
	});
});

describe("session lifecycle selection and reclaim", () => {
	test("applies the title's saved subtitle language when another version of the title is in progress", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		const otherVersion = await seedOtherVersion("meta-1", "/media/f-other.mkv");
		await db.client().insert(schema.profileStreamPrefs).values({ profileId: "profile-1", metadataId: "meta-1", subtitleLanguage: "eng" });
		await db
			.client()
			.insert(schema.playbackProgress)
			.values({ profileId: "profile-1", mediaFileId: otherVersion, position: 600, duration: 1200, completed: false });
		const { service } = createService();

		const session = await service.createPlaybackSession({ mediaFileId }, "profile-1", "idem-7", { userId: "user-1" });

		expect(session.subtitleId).toBe("sub-eng");
	});

	test("prefers the title's saved subtitle language over a conflicting profile language", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		const otherVersion = await seedOtherVersion("meta-1", "/media/f-other.mkv");
		await profilePreferencesRepository.applyUpdate({ profileId: "profile-1", body: { subtitleLanguage: "pol" } });
		await db.client().insert(schema.profileStreamPrefs).values({ profileId: "profile-1", metadataId: "meta-1", subtitleLanguage: "eng" });
		await db
			.client()
			.insert(schema.playbackProgress)
			.values({ profileId: "profile-1", mediaFileId: otherVersion, position: 600, duration: 1200, completed: false });
		const { service } = createService();

		const session = await service.createPlaybackSession({ mediaFileId }, "profile-1", "idem-9", { userId: "user-1" });

		expect(session.subtitleId).toBe("sub-eng");
	});

	test("ignores the title's saved subtitle language when the viewer has no progress on it", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		await db.client().insert(schema.profileStreamPrefs).values({ profileId: "profile-1", metadataId: "meta-1", subtitleLanguage: "eng" });
		const { service } = createService();

		const session = await service.createPlaybackSession({ mediaFileId }, "profile-1", "idem-8", { userId: "user-1" });

		expect(session.subtitleId).toBeNull();
	});

	test("requireSession refuses a path-like session id", () => {
		const { service } = createService();

		expect(() => service.requireSession("../../etc")).toThrow(
			expect.objectContaining({ category: "validation", code: "stream.id_invalid" }),
		);
	});

	test("at the session limit, a profile starting another version of a title takes over its older session slot", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		const olderVersion = await seedOtherVersion("meta-1", "/media/f-older.mkv");
		const { service, calls } = createService({
			reserveResults: [false, true],
			profileSessions: [{ sessionId: "older", mediaFileId: olderVersion }],
		});

		const session = await service.createPlaybackSession({ mediaFileId }, "profile-1", "key-reclaim", { userId: "user-1" });

		expect(calls.releasedSessions).toEqual(["older"]);
		expect(calls.registered).toHaveLength(1);
		expect(session.heartbeatIntervalMs).toBe(10_000);
	});

	test("advertises the configured heartbeat cadence to the player", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		systemSettingsStore.setRuntimeValue("stream.heartbeatIntervalMs", 25_000);
		const { service } = createService();

		const session = await service.createPlaybackSession({ mediaFileId }, "profile-1", "heartbeat-setting", { userId: "user-1" });

		expect(session.heartbeatIntervalMs).toBe(25_000);
	});

	test("an idempotent replay keeps the queue position resolved at creation", async () => {
		await seedViewer();
		await seedSeriesFiles();
		await profilePreferencesRepository.reset({ profileId: "profile-1" });
		const { service } = createService();

		const first = await service.createPlaybackSession({ mediaFileId: "queue-mf1" }, "profile-1", "idem-queue", { userId: "user-1" });
		await new SeriesPreferencesService(profilePreferencesRepository).setEpisodeOrder(
			"show-queue",
			{ mode: "manual", episodeIds: ["queue-e3", "queue-e2", "queue-e1"] },
			"profile-1",
		);
		const replay = await service.createPlaybackSession({ mediaFileId: "queue-mf1" }, "profile-1", "idem-queue", { userId: "user-1" });

		expect(first.queue).toEqual({ position: 1, total: 3 });
		expect(replay.queue).toEqual({ position: 1, total: 3 });
	});

	test("at the session limit, a profile streaming only other titles is still refused", async () => {
		await seedViewer();
		const mediaFileId = await seedMovieFile();
		const otherTitle = await insertMovieMediaFile(db.client(), "/media/x.mkv", "meta-9");
		const { service, calls } = createService({
			reserveFails: true,
			profileSessions: [{ sessionId: "other", mediaFileId: otherTitle }],
		});

		await expect(service.createPlaybackSession({ mediaFileId }, "profile-1", "key-refused", { userId: "user-1" })).rejects.toMatchObject({
			code: "stream.limit_reached",
		});
		expect(calls.releasedSessions).toEqual([]);
	});
});
