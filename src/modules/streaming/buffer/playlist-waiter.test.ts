import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $, sleep, spawn } from "bun";
import { systemResourcesService } from "@/config/system-resources.service";
import { ffmpegProcessTracker } from "@/integrations/ffmpeg/process/ffmpeg.process-tracker";
import { playlistFileCache } from "@/modules/streaming/playlist/playlist.cache";
import { SessionStore } from "@/modules/streaming/runtime/session-state/session.store";
import { SessionReservationTracker } from "@/modules/streaming/runtime/session-state/session-reservation.tracker";
import type { StreamingSession } from "@/modules/streaming/streaming.types";
import { registerStorageHealthPort } from "@/utils/storage/storage-health.ports";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { createMockPlaybackDecision } from "../../../../tests/helpers/streaming.helper";
import { PlaylistWaiter } from "./playlist.waiter";

const root = join(tmpdir(), `reelvault-playlist-waiter-${Date.now()}`);
/** The cushion window the waiter uses after the playlist appears. */
const CUSHION_MS = 2_000;
const ONE_SEGMENT_PLAYLIST = "#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:4.0,\nseg_0.m4s\n";
const TWO_SEGMENT_PLAYLIST = "#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:4.0,\nseg_0.m4s\n#EXTINF:4.0,\nseg_1.m4s\n";
const spawnedProcs: Bun.Subprocess[] = [];

function fakeProcess(exitCode: number | null): Bun.Subprocess {
	const proc = exitCode === null ? spawn(["sleep", "10"]) : spawn(["sh", "-c", `exit ${exitCode}`]);
	spawnedProcs.push(proc);

	return proc;
}

// Each case gets its own directory so the "playlist exists" state is isolated.
function createWaiter(caseName: string, options: { session?: { exitCode: number | null } | null; pending?: boolean } = {}) {
	const dir = join(root, caseName);
	const store = new SessionStore();
	const reservations = new SessionReservationTracker(store, 5);
	let process: Bun.Subprocess | undefined;
	if (options.session) {
		store.register({
			id: "s1",
			mediaFileId: "file-1",
			profileId: "profile-1",
			decision: createMockPlaybackDecision({ mode: "direct-stream" }),
			inputPath: "/media/f.mkv",
			tempDir: dir,
		});
		process = fakeProcess(options.session.exitCode);
		store.attachProcess("s1", process, 0);
	}

	if (options.pending) reservations.reserve("s1");

	const waiter = new PlaylistWaiter(store, reservations, (_sessionId, fileName) => join(dir, fileName), 4);

	return { waiter, dir, process, store };
}

/**
 * Appends the second segment inside the `afterReads`-th cushion read, so detection
 * lands on the next read regardless of timer jitter; the elapsed time then pins
 * the poll interval itself (`afterReads` ticks).
 */
async function detectSecondSegmentAfterReads(caseName: string, afterReads: number): Promise<{ reads: number; elapsedMs: number }> {
	const { waiter, dir } = createWaiter(caseName, { session: { exitCode: null } });
	await mkdir(dir, { recursive: true });
	const playlistPath = join(dir, "playlist.m3u8");
	await writeFile(playlistPath, ONE_SEGMENT_PLAYLIST);
	const cushion = stubMethod(systemResourcesService, "scaledTimeoutMs", () => CUSHION_MS);
	const originalRead = playlistFileCache.read.bind(playlistFileCache);
	let reads = 0;
	const readSpy = stubMethod(
		playlistFileCache,
		"read",
		async (sessionId: string, path: string, segmentDuration: number, generation?: number) => {
			reads += 1;
			const result = await originalRead(sessionId, path, segmentDuration, generation);
			if (reads === afterReads) await writeFile(playlistPath, TWO_SEGMENT_PLAYLIST);

			return result;
		},
	);
	const started = Date.now();

	try {
		await waiter.waitForPlaylist("s1", 60_000, () => Promise.resolve(false));
	} finally {
		readSpy.restore();
		cushion.restore();
	}

	return { reads, elapsedMs: Date.now() - started };
}

async function cleanUp(): Promise<void> {
	for (const p of spawnedProcs) {
		try {
			p.kill();
		} catch {
			// intentionally empty
		}
	}

	await $`rm -rf ${root}`.quiet();
}

/**
 * `exitOrFallback` is private, and whether its race branch settles has no public
 * observable — the waiter outcome is already decided by the winning branch — so
 * the loser tests drive that branch directly.
 */
function runExitOrFallback(
	waiter: PlaylistWaiter,
	invocation: {
		sessionId: string;
		playlistPath: string;
		spawned: Bun.Subprocess | undefined;
		retryWithSoftwareEncoder: (sessionId: string, session: StreamingSession) => Promise<boolean>;
		signal: AbortSignal;
	},
): Promise<unknown> {
	const args = [invocation.sessionId, invocation.playlistPath, invocation.spawned, invocation.retryWithSoftwareEncoder, invocation.signal];

	return Reflect.apply(Reflect.get(waiter, "exitOrFallback"), waiter, args);
}

/** The state a playlist request meets right after session creation: reserved, ffmpeg still being spawned. */
async function spawnWhileWaiting(caseName: string, store: SessionStore, dir: string): Promise<Bun.Subprocess> {
	await sleep(40);
	store.register({
		id: "s1",
		mediaFileId: "file-1",
		profileId: "profile-1",
		decision: createMockPlaybackDecision({ mode: "transcode" }),
		inputPath: "/media/f.mkv",
		tempDir: join(dir, caseName),
	});
	const dead = fakeProcess(218);
	store.attachProcess("s1", dead, 0);

	return dead;
}

describe("playlist waiter", () => {
	afterAll(async () => {
		for (const p of spawnedProcs) {
			try {
				p.kill();
			} catch {
				// intentionally empty
			}
		}

		await $`rm -rf ${root}`.quiet();
	});

	test("finishes fast when the playlist already has the target segments", async () => {
		const { waiter, dir } = createWaiter("complete", { session: { exitCode: null } });
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "playlist.m3u8"), "#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:4.0,\nseg_0.m4s\n#EXTINF:4.0,\nseg_1.m4s\n");
		// The cushion after the playlist appears is scaled by the host's speed, so it
		// is pinned here: the bound below is then a fixed number, not a race against
		// how fast the runner happens to be.
		const cushion = stubMethod(systemResourcesService, "scaledTimeoutMs", () => CUSHION_MS);
		const started = Date.now();

		try {
			await waiter.waitForPlaylist("s1", 60_000, () => Promise.resolve(false));
		} finally {
			cushion.restore();
		}

		// The playlist already carries the target segments, so the waiter must not
		// sit out the cushion window.
		expect(Date.now() - started).toBeLessThan(CUSHION_MS / 2);
	});

	test("returns on two segments inside the cushion window", async () => {
		const { waiter, dir } = createWaiter("cushion-polls", { session: { exitCode: null } });
		await mkdir(dir, { recursive: true });
		const playlistPath = join(dir, "playlist.m3u8");
		await writeFile(playlistPath, "#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:4.0,\nseg_0.m4s\n");
		const cushion = stubMethod(systemResourcesService, "scaledTimeoutMs", () => CUSHION_MS);
		const originalRead = playlistFileCache.read.bind(playlistFileCache);
		let reads = 0;
		const readSpy = stubMethod(
			playlistFileCache,
			"read",
			(sessionId: string, playlistPath: string, segmentDuration: number, generation?: number) => {
				reads += 1;

				return originalRead(sessionId, playlistPath, segmentDuration, generation);
			},
		);
		const started = Date.now();

		try {
			const waiting = waiter.waitForPlaylist("s1", 60_000, () => Promise.resolve(false));
			// The playlist is appended one segment at a time. The second segment
			// lands inside the 2 s cushion, before the poll deadline.
			await sleep(700);
			await writeFile(playlistPath, "#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:4.0,\nseg_0.m4s\n#EXTINF:4.0,\nseg_1.m4s\n");
			await waiting;
		} finally {
			readSpy.restore();
			cushion.restore();
		}

		expect(reads).toBeGreaterThanOrEqual(14);
		expect(reads).toBeLessThanOrEqual(18);
		expect(Date.now() - started).toBeLessThan(CUSHION_MS);
	});

	test("throws when the playlist is missing and no session or reservation exists", async () => {
		const { waiter } = createWaiter("no-session");

		await expect(waiter.waitForPlaylist("s1", 50, () => Promise.resolve(false))).rejects.toMatchObject({
			category: "internal",
			code: "streaming_process_not_started",
		});
	});

	test("throws when the process exits before creating the playlist", async () => {
		const { waiter } = createWaiter("dead-process", { session: { exitCode: 1 } });

		await expect(waiter.waitForPlaylist("s1", 50, () => Promise.resolve(false))).rejects.toMatchObject({
			category: "internal",
			code: "streaming_process_exited",
		});
	});

	test("refuses to retry a process that already exited when software restart is declined", async () => {
		const { waiter, process } = createWaiter("exited-before-retry", { session: { exitCode: 1 } });
		if (!process) throw new Error("test setup did not create a process");
		// Make the exit code observable to the waiter before it enters the wait.
		await process.exited;

		await expect(waiter.waitForPlaylist("s1", 50, () => Promise.resolve(false))).rejects.toMatchObject({
			category: "internal",
			code: "streaming_process_exited",
		});
	});

	test("carries ffmpeg's last lines when the process dies before the playlist", async () => {
		const { waiter, process } = createWaiter("dead-process-stderr", { session: { exitCode: 137 } });
		if (!process) throw new Error("test setup did not create a process");
		const stderr = "Out of memory: Killed process 123 (ffmpeg)";
		ffmpegProcessTracker.track(process, "streaming", () => stderr);

		try {
			const failure: unknown = await waiter.waitForPlaylist("s1", 50, async () => false).catch((error: unknown) => error);
			expect(failure).toMatchObject({ category: "internal", code: "streaming_process_exited" });
			expect((failure as Error).message).toContain(stderr);
		} finally {
			ffmpegProcessTracker.forgetStderrTail(process);
		}
	});

	test("surfaces the generation timeout while the playlist of a pending reservation is missing", async () => {
		const { waiter } = createWaiter("pending", { pending: true });

		const failure: unknown = await waiter.waitForPlaylist("s1", 60, async () => false).catch((error: unknown) => error);

		expect(failure).toMatchObject({ category: "timeout", code: "playlist_generation_timeout" });
	});
});

describe("playlist waiter when storage is degraded or the client disconnects", () => {
	test("raises storage.unavailable for a playlist on a degraded root instead of reporting the process missing", async () => {
		const { waiter } = createWaiter("degraded-root");
		registerStorageHealthPort({
			getRootForPath: () => root,
			isRootDegraded: () => true,
			recordFailure: () => undefined,
			recordSuccess: () => undefined,
		});

		try {
			await expect(waiter.waitForPlaylist("s1", 5_000, () => Promise.resolve(false))).rejects.toMatchObject({
				category: "internal",
				code: "storage.unavailable",
			});
		} finally {
			registerStorageHealthPort(undefined);
		}
	});

	test("rejects with the client disconnect while the playlist of a pending reservation is still missing", async () => {
		const { waiter } = createWaiter("pending-aborted", { pending: true });
		const controller = new AbortController();
		const reason = new Error("client gone");
		controller.abort(reason);

		await expect(waiter.waitForPlaylist("s1", 60_000, () => Promise.resolve(false), controller.signal)).rejects.toBe(reason);
	});
});

describe("playlist waiter cushion poll quantization", () => {
	afterAll(cleanUp);

	test("detects the second segment on the third read when it lands after the second", async () => {
		const { reads, elapsedMs } = await detectSecondSegmentAfterReads("quantize-2", 2);

		expect(reads).toBe(3);
		// Two 50 ms ticks put detection at ~100 ms; a 250 ms tick would land at ~500 ms.
		expect(elapsedMs).toBeGreaterThanOrEqual(90);
		expect(elapsedMs).toBeLessThan(300);
	});

	test("detects the second segment on the fifteenth read when it lands after the fourteenth", async () => {
		const { reads, elapsedMs } = await detectSecondSegmentAfterReads("quantize-14", 14);

		expect(reads).toBe(15);
		// Fourteen 50 ms ticks put detection at ~700 ms; a 250 ms tick would
		// exhaust the 2 s cushion at 8 reads, a 20 ms tick would arrive at ~280 ms.
		expect(elapsedMs).toBeGreaterThanOrEqual(600);
		expect(elapsedMs).toBeLessThan(1_000);
	});
});

describe("playlist waiter cushion cache reuse", () => {
	afterAll(cleanUp);

	test("reuses the generation-keyed cache entry primed for the session during the cushion wait", async () => {
		const { waiter, dir, store } = createWaiter("cushion-generation", { session: { exitCode: null } });
		await mkdir(dir, { recursive: true });
		const playlistPath = join(dir, "playlist.m3u8");
		await writeFile(playlistPath, "#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:4.0,\nseg_0.m4s\n#EXTINF:4.0,\nseg_1.m4s\n");
		const generation = store.get("s1")?.generation;
		if (generation === undefined) throw new Error("test setup did not register a session");
		const cushion = stubMethod(systemResourcesService, "scaledTimeoutMs", () => CUSHION_MS);
		playlistFileCache.invalidate("s1");

		try {
			// The playlist service primes the shared cache at the session generation
			// before the waiter polls it for the cushion.
			const primed = await playlistFileCache.read("s1", playlistPath, 4, generation);
			if (!primed.ok) throw new Error("expected the priming playlist read to succeed");
			await waiter.waitForPlaylist("s1", 60_000, () => Promise.resolve(false));
			const after = await playlistFileCache.read("s1", playlistPath, 4, generation);
			if (!after.ok) throw new Error("expected the playlist read after the cushion wait to succeed");

			// A cushion read at the same generation is a cache hit, so the primed
			// views survive the wait untouched instead of being re-read and re-parsed.
			expect(after.playlist).toBe(primed.playlist);
		} finally {
			cushion.restore();
			playlistFileCache.invalidate("s1");
		}
	});
});

describe("playlist waiter when ffmpeg dies while it spawns", () => {
	afterAll(cleanUp);

	test("falls back to the software encoder when ffmpeg dies while the playlist request waits for it to spawn", async () => {
		const { waiter, dir, store } = createWaiter("dies-while-spawning", { pending: true });
		await mkdir(dir, { recursive: true });
		const restart = async (): Promise<boolean> => {
			store.attachProcess("s1", fakeProcess(null), 0);
			await writeFile(
				join(dir, "playlist.m3u8"),
				"#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:4.0,\nseg_0.m4s\n#EXTINF:4.0,\nseg_1.m4s\n",
			);

			return true;
		};

		const [, result] = await Promise.all([
			spawnWhileWaiting("dies-while-spawning", store, root),
			waiter.waitForPlaylist("s1", 5_000, restart).then(() => "played"),
		]);

		expect(result).toBe("played");
	});

	test("serves the playlist of a short clip whose ffmpeg exited cleanly before the watcher noticed the file", async () => {
		const { waiter, dir, store } = createWaiter("short-clip", { pending: true });
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "playlist.m3u8"), "#EXTM3U\n#EXTINF:1.0,\nseg_0.m4s\n#EXT-X-ENDLIST\n");
		store.register({
			id: "s1",
			mediaFileId: "file-1",
			profileId: "profile-1",
			decision: createMockPlaybackDecision({ mode: "direct-stream" }),
			inputPath: "/media/f.mkv",
			tempDir: dir,
		});
		store.attachProcess("s1", fakeProcess(0), 0);

		await expect(waiter.waitForPlaylist("s1", 5_000, async () => false)).resolves.toBeUndefined();
	});

	test("reports the exit at once when ffmpeg dies while the playlist request waits for it to spawn and no fallback is left", async () => {
		const { waiter, dir, store } = createWaiter("dies-no-fallback", { pending: true });
		const started = Date.now();

		const [, failure] = await Promise.all([
			spawnWhileWaiting("dies-no-fallback", store, dir),
			waiter.waitForPlaylist("s1", 5_000, async () => false).catch((error: unknown) => error),
		]);

		expect({ failure, quick: Date.now() - started < 2_000 }).toMatchObject({
			failure: { category: "internal", code: "streaming_process_exited" },
			quick: true,
		});
	});
});

describe("playlist waiter race loser", () => {
	afterAll(cleanUp);

	test("settles on abort while ffmpeg runs and the playlist is still missing", async () => {
		const { waiter, dir, process } = createWaiter("loser-running-process", { session: { exitCode: null } });
		if (!process) throw new Error("test setup did not create a process");
		const controller = new AbortController();
		const reason = new DOMException("The client disconnected", "AbortError");
		const losing = runExitOrFallback(waiter, {
			sessionId: "s1",
			playlistPath: join(dir, "playlist.m3u8"),
			spawned: process,
			retryWithSoftwareEncoder: async () => false,
			signal: controller.signal,
		});

		controller.abort(reason);

		await expect(losing).rejects.toBe(reason);
	});

	test("settles on abort while still waiting for ffmpeg to spawn", async () => {
		const { waiter, dir } = createWaiter("loser-awaiting-spawn", { pending: true });
		const controller = new AbortController();
		const reason = new DOMException("The client disconnected", "AbortError");
		const losing = runExitOrFallback(waiter, {
			sessionId: "s1",
			playlistPath: join(dir, "playlist.m3u8"),
			spawned: undefined,
			retryWithSoftwareEncoder: async () => false,
			signal: controller.signal,
		});

		controller.abort(reason);

		await expect(losing).rejects.toBe(reason);
	});
});
