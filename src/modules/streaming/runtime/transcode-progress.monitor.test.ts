import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { eq } from "drizzle-orm";

import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { diagnosticsService } from "@/modules/streaming/diagnostics/diagnostics.service";
import { playlistFileCache } from "@/modules/streaming/playlist/playlist.cache";
import { PLAYLIST_FILE_NAME } from "@/modules/streaming/utils/segment-name.utils";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { createMockPlaybackDecision } from "../../../../tests/helpers/streaming.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { SessionStore } from "./session-state/session.store";
import { streamingManager } from "./streaming.manager";
import { parseTimeToMs, TranscodeProgressMonitor, transcodeProgressMonitor } from "./transcode-progress.monitor";

const db = useTestDatabase();
const START_MS = 1_000_000;
let clockMs = START_MS;
let clock: MethodStub;
const realtimeStubs: MethodStub[] = [];

beforeEach(async () => {
	clockMs = START_MS;
	clock = stubMethod(Date, "now", () => clockMs);
	await workerOperationRepository.create({ id: "op-1", type: "streaming-session" });
});

afterEach(() => {
	clock.restore();
	for (const stub of realtimeStubs.splice(0).toReversed()) stub.restore();
});

function stubRealtime(method: string): MethodStub {
	const stub = stubMethod(realtimeService, method, () => undefined);
	realtimeStubs.push(stub);

	return stub;
}

function createStore(durationMs: number | null = 600_000): SessionStore {
	const store = new SessionStore();
	store.register({
		id: "s1",
		mediaFileId: "file-1",
		profileId: "p1",
		decision: createMockPlaybackDecision(),
		inputPath: "/media/input.mkv",
		tempDir: "/tmp/s1",
		durationMs,
	});
	store.setSessionOperation("s1", "op-1");

	return store;
}

function startMonitor(store: SessionStore): TranscodeProgressMonitor {
	const monitor = new TranscodeProgressMonitor();
	monitor.attachStore(store);

	return monitor;
}

function ffmpegProgress(time: string, speed = "4.0x") {
	return { frame: 1, fps: 30, time, speed };
}

async function progressInDb(): Promise<number | null | undefined> {
	return (await workerOperationRepository.findById("op-1"))?.progressPercent;
}

async function runningSlotsInDb(): Promise<number | undefined> {
	return (await workerOperationRepository.findById("op-1"))?.runningItems;
}

describe("parseTimeToMs", () => {
	test.each([
		["00:01:30.500", 90_500],
		["01:00:00", 3_600_000],
		["05:10", 310_000],
	])("reads the ffmpeg time stamp %s as %i milliseconds", (time, milliseconds) => {
		expect(parseTimeToMs(time)).toBe(milliseconds);
	});

	test.each(["N/A", "", "1:2:3:4"])("returns null for the value %j", (time) => {
		expect(parseTimeToMs(time)).toBeNull();
	});
});

describe("TranscodeProgressMonitor progress", () => {
	test("writes the transcode percent to the session and to its streaming operation", async () => {
		const store = createStore(600_000);

		await startMonitor(store).onFfmpegProgress("s1", ffmpegProgress("00:05:00.000", "4.2x"));

		expect(store.get("s1")).toMatchObject({ transcodePositionMs: 300_000, transcodePercent: 50, transcodeSpeed: "4.2x" });
		expect(await progressInDb()).toBe(50);
	});

	test("leaves the operation's progress unset when the session duration is unknown", async () => {
		const store = createStore(null);

		await startMonitor(store).onFfmpegProgress("s1", ffmpegProgress("00:01:00.000", "3.0x"));

		expect(store.get("s1")).toMatchObject({ transcodePositionMs: 60_000, transcodePercent: null });
		expect(await progressInDb()).toBeNull();
	});

	test("throttles operation writes to one per second but always writes 100%", async () => {
		const monitor = startMonitor(createStore(600_000));

		await monitor.onFfmpegProgress("s1", ffmpegProgress("00:05:00.000"));
		expect(await progressInDb()).toBe(50);

		clockMs += 500;
		await monitor.onFfmpegProgress("s1", ffmpegProgress("00:06:00.000"));
		expect(await progressInDb()).toBe(50);

		clockMs += 500;
		await monitor.onFfmpegProgress("s1", ffmpegProgress("00:06:00.000"));
		expect(await progressInDb()).toBe(60);

		clockMs += 100;
		await monitor.onFfmpegProgress("s1", ffmpegProgress("00:10:00.000"));
		expect(await progressInDb()).toBe(100);
	});

	test("reports the parsed position and percent for the first progress line", () => {
		const store = createStore(600_000);
		const monitor = startMonitor(store);

		expect(monitor.shouldWriteProgress("s1", ffmpegProgress("00:05:00.000", "4.2x"))).toEqual({ positionMs: 300_000, percent: 50 });
		expect(store.get("s1")?.transcodePositionMs).toBe(300_000);
		expect(store.get("s1")?.transcodePercent).toBe(50);
		expect(store.get("s1")?.transcodeSpeed).toBe("4.2x");
	});

	test("refuses same-percent and throttled percent changes at the gate until one second passes", async () => {
		const monitor = startMonitor(createStore(600_000));

		await monitor.onFfmpegProgress("s1", ffmpegProgress("00:05:00.000"));

		clockMs += 500;
		expect(monitor.shouldWriteProgress("s1", ffmpegProgress("00:05:00.000"))).toBe(false);
		expect(monitor.shouldWriteProgress("s1", ffmpegProgress("00:06:00.000"))).toBe(false);

		clockMs += 500;
		expect(monitor.shouldWriteProgress("s1", ffmpegProgress("00:06:00.000"))).toEqual({ positionMs: 360_000, percent: 60 });
	});

	test("writes the gate's percent to the operation when the callback consumes the threaded values", async () => {
		const store = createStore(600_000);
		const monitor = startMonitor(store);
		const progress = ffmpegProgress("00:05:00.000");

		const gated = monitor.shouldWriteProgress("s1", progress);
		if (!gated) throw new Error("first progress line must be due for a write");
		await monitor.onFfmpegProgress("s1", progress, gated);

		expect(await progressInDb()).toBe(50);
		expect(store.get("s1")?.transcodePositionMs).toBe(300_000);
		expect(store.get("s1")?.transcodePercent).toBe(50);
	});

	test("refuses a malformed time at the gate without moving the session position", async () => {
		const store = createStore(600_000);
		const monitor = startMonitor(store);

		await monitor.onFfmpegProgress("s1", ffmpegProgress("00:05:00.000"));
		clockMs += 2_000;

		expect(monitor.shouldWriteProgress("s1", ffmpegProgress("N/A", "9.9x"))).toBe(false);
		expect(store.get("s1")?.transcodePositionMs).toBe(300_000);
		expect(store.get("s1")?.transcodePercent).toBe(50);
		expect(store.get("s1")?.transcodeSpeed).toBe("4.0x");
	});

	test("ignores events for a session the monitor does not track", async () => {
		const monitor = startMonitor(createStore(600_000));

		await monitor.onFfmpegProgress("missing", ffmpegProgress("00:05:00.000"));
		await monitor.onFfmpegExit("missing", 0, null);
		await monitor.onProcessAttached("missing");

		expect(await progressInDb()).toBeNull();
		expect(await runningSlotsInDb()).toBe(0);
	});
});

describe("TranscodeProgressMonitor streaming slot", () => {
	test("a natural EOF releases the streaming slot and reports 100%, while a kill keeps the slot", async () => {
		const store = createStore(600_000);
		const monitor = startMonitor(store);

		await monitor.onProcessAttached("s1");
		expect(await runningSlotsInDb()).toBe(1);

		await monitor.onFfmpegExit("s1", 0, 15);
		expect(await runningSlotsInDb()).toBe(1);

		await monitor.onFfmpegExit("s1", 0, null);
		expect(await runningSlotsInDb()).toBe(0);
		expect(store.get("s1")).toMatchObject({ transcodePercent: 100, transcodePositionMs: 600_000 });
	});

	test("claims the slot once per session and reclaims it only after a natural EOF", async () => {
		const monitor = startMonitor(createStore(600_000));

		await monitor.onProcessAttached("s1");
		await monitor.onProcessAttached("s1");
		expect(await runningSlotsInDb()).toBe(1);

		await monitor.onFfmpegExit("s1", 0, 15);
		await monitor.onProcessAttached("s1");
		expect(await runningSlotsInDb()).toBe(1);

		await monitor.onFfmpegExit("s1", 0, null);
		expect(await runningSlotsInDb()).toBe(0);
		await monitor.onProcessAttached("s1");
		expect(await runningSlotsInDb()).toBe(1);
	});

	test("a late slot claim does not resurrect a cancelled operation", async () => {
		await db
			.client()
			.update(schema.workerOperations)
			.set({ status: "cancelled", cancelRequested: true })
			.where(eq(schema.workerOperations.id, "op-1"));

		await startMonitor(createStore(600_000)).onProcessAttached("s1");

		expect(await workerOperationRepository.findById("op-1")).toMatchObject({ status: "cancelled", runningItems: 0 });
	});

	test("releasing a session frees its streaming slot and clears its progress throttle", async () => {
		const monitor = startMonitor(createStore(600_000));
		await monitor.onProcessAttached("s1");
		await monitor.onFfmpegProgress("s1", ffmpegProgress("00:05:00.000"));

		clockMs += 100;
		await monitor.onSessionReleased("s1", "op-1");
		expect(await runningSlotsInDb()).toBe(0);

		// Still inside the one-second window of the 50% write: only a cleared throttle lets 60% land.
		clockMs += 100;
		await monitor.onFfmpegProgress("s1", ffmpegProgress("00:06:00.000"));
		expect(await progressInDb()).toBe(60);
	});
});

describe("TranscodeProgressMonitor transcode frames", () => {
	test("sends one transcode frame identical to the transcode-progress route body for the session", async () => {
		const sessionFrames = stubRealtime("sendToSession");
		const sessionId = "session-frame-identical";
		const client = db.client();
		const mediaFileId = await insertMovieMediaFile(client, "/media/frame-identical.mkv", "frame-identical");
		await client.update(schema.mediaFiles).set({ duration: 600 }).where(eq(schema.mediaFiles.id, mediaFileId));
		streamingManager.registerSession(sessionId, {
			mediaFileId,
			profileId: "p1",
			decision: createMockPlaybackDecision(),
			inputPath: "/media/input.mkv",
			durationMs: 600_000,
		});
		streamingManager.setSessionOperation(sessionId, "op-1");

		const segmentDuration = serverConfig.stream.hlsSegmentDurationSeconds;
		const playlistPath = streamingManager.getFilePath(sessionId, PLAYLIST_FILE_NAME);
		try {
			await mkdir(dirname(playlistPath), { recursive: true });
			await writeFile(
				playlistPath,
				`#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:${segmentDuration}.0,\nseg_0.m4s\n#EXTINF:${segmentDuration}.0,\nseg_1.m4s\n`,
			);
			playlistFileCache.invalidate(sessionId);

			await transcodeProgressMonitor.onFfmpegProgress(sessionId, ffmpegProgress("00:05:00.000", "4.2x"));
			const routeBody = await diagnosticsService.getTranscodeProgress(sessionId);

			expect(sessionFrames.calls).toHaveLength(1);
			expect(sessionFrames.calls[0]?.[0]).toBe(sessionId);
			expect(sessionFrames.calls[0]?.[1]).toBe("playback:transcode:progress");
			expect(sessionFrames.calls[0]?.[2]).toEqual(routeBody);
			// Literal pins on the route body itself, so identical-but-empty cannot pass.
			expect(routeBody.segments).toBe(2);
			expect(routeBody.transcodedSeconds).toBe(segmentDuration * 2);
			expect(routeBody.duration).toBe(600);
			expect(routeBody.ranges).toEqual([{ startTime: 0, endTime: segmentDuration * 2, startSegment: 0, endSegment: 1, segmentCount: 2 }]);
		} finally {
			await transcodeProgressMonitor.onSessionReleased(sessionId);
			playlistFileCache.invalidate(sessionId);
			await streamingManager.discardSession(sessionId);
		}
	});

	test("sends no second transcode frame while the percent stays the same", async () => {
		const sessionFrames = stubRealtime("sendToSession");
		const monitor = startMonitor(createStore(600_000));

		await monitor.onFfmpegProgress("s1", ffmpegProgress("00:05:00.000"));
		clockMs += 1_100;
		await monitor.onFfmpegProgress("s1", ffmpegProgress("00:05:00.000", "9.9x"));

		expect(sessionFrames.calls).toHaveLength(1);
	});

	test("routes the transcode frame to the playback session room only", async () => {
		const sessionFrames = stubRealtime("sendToSession");
		const profileFrames = stubRealtime("sendToProfile");
		const adminFrames = stubRealtime("broadcastToAdmins");
		const broadcastFrames = stubRealtime("broadcast");
		const monitor = startMonitor(createStore(600_000));

		await monitor.onFfmpegProgress("s1", ffmpegProgress("00:05:00.000"));

		expect(sessionFrames.calls).toHaveLength(1);
		expect(sessionFrames.calls[0]?.[0]).toBe("s1");
		expect(profileFrames.calls).toHaveLength(0);
		expect(adminFrames.calls).toHaveLength(0);
		expect(broadcastFrames.calls).toHaveLength(0);
	});
});
