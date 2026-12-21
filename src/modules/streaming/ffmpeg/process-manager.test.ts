import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { TranscodeConfig } from "@reelvault/sdk/common";
import { $, spawn } from "bun";

import { SessionReservationTracker } from "@/modules/streaming/runtime/session-state/session-reservation.tracker";
import { SessionStore } from "@/modules/streaming/runtime/session-state/session.store";

import { createMockPlaybackDecision } from "../../../../tests/helpers/streaming.helper";
import { ProcessManager } from "./process.manager";

const root = join(tmpdir(), `reelvault-process-manager-${randomUUID()}`);

const config: TranscodeConfig = {
	maxSessions: 1,
	inactivityTimeout: 60_000,
	cleanupInterval: 60_000,
	tempRootDir: root,
	hlsSegmentDuration: 4,
};

function createStore() {
	return new SessionStore();
}

describe("process manager", () => {
	afterAll(async () => {
		await $`rm -rf ${root}`.quiet();
	});

	test("rejects a new session at the global session limit", async () => {
		const store = createStore();
		store.register({
			id: "occupied",
			mediaFileId: "file-0",
			profileId: "profile-1",
			decision: createMockPlaybackDecision({ mode: "transcode" }),
			inputPath: "/media/f.mkv",
			tempDir: join(root, "occupied"),
		});
		store.attachProcess("occupied", spawn(["true"]), 0);
		const manager = new ProcessManager(config, store, new SessionReservationTracker(store, 1));
		const session = store.register({
			id: "s1",
			mediaFileId: "file-1",
			profileId: "profile-1",
			decision: createMockPlaybackDecision({ mode: "transcode" }),
			inputPath: "/media/f.mkv",
			tempDir: join(root, "s1"),
		});

		await expect(
			manager.startSession({
				sessionId: "s1",
				session,
				inputPath: "/media/f.mkv",
				decision: createMockPlaybackDecision({ mode: "transcode" }),
				startTime: 0,
				timelineStart: 0,
			}),
		).rejects.toMatchObject({ category: "conflict", code: "stream.limit_reached" });
	});

	test("ensureTempDirectory replaces leftover session files with an empty directory", async () => {
		const store = createStore();
		const manager = new ProcessManager(config, store, new SessionReservationTracker(store, 1));
		const tempDir = join(root, "session-1");
		await manager.ensureTempDirectory(tempDir);
		await writeFile(join(tempDir, "stale-seg_0.m4s"), "old");
		await manager.ensureTempDirectory(tempDir);

		expect(await readdir(tempDir)).toEqual([]);
	});

	test("removeTempDirectory deletes an existing directory and tolerates a missing one", async () => {
		const store = createStore();
		const manager = new ProcessManager(config, store, new SessionReservationTracker(store, 1));
		const tempDir = join(root, "session-2");
		await manager.ensureTempDirectory(tempDir);

		await manager.removeTempDirectory(tempDir);
		await expect(stat(tempDir)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(manager.removeTempDirectory(tempDir)).resolves.toBeUndefined();
	});

	test("retryWithSoftwareEncoder is a no-op success when the session already fell back", async () => {
		const store = createStore();
		const manager = new ProcessManager(config, store, new SessionReservationTracker(store, 1));
		const softwareFallbackSessions = new Set<string>(["s1"]);
		let prepareCalls = 0;
		const session = store.register({
			id: "s1",
			mediaFileId: "file-1",
			profileId: "profile-1",
			decision: createMockPlaybackDecision({ mode: "transcode", videoTranscode: true }),
			inputPath: "/media/f.mkv",
			tempDir: join(root, "s1"),
		});

		const result = await manager.retryWithSoftwareEncoder({
			sessionId: "s1",
			session,
			softwareFallbackSessions,
			softwareTranscodeLimit: 1,
			prepareSession: () => {
				prepareCalls += 1;

				return Promise.resolve();
			},
			startSession: async () => {
				/* intentionally empty */
			},
		});

		expect(result).toBe(true);
		expect(prepareCalls).toBe(0);
	});

	test("retryWithSoftwareEncoder refuses for software decisions (nowhere left to fall back)", async () => {
		const store = createStore();
		const manager = new ProcessManager(config, store, new SessionReservationTracker(store, 1));
		const session = store.register({
			id: "s1",
			mediaFileId: "file-1",
			profileId: "profile-1",
			decision: createMockPlaybackDecision({ mode: "transcode", videoTranscode: true, forceSoftware: true }),
			inputPath: "/media/f.mkv",
			tempDir: join(root, "s1"),
		});

		// forceSoftware = true disqualifies the session from another fallback.
		const result = await manager.retryWithSoftwareEncoder({
			sessionId: "s1",
			session,
			softwareFallbackSessions: new Set<string>(),
			softwareTranscodeLimit: 1,
			prepareSession: () => Promise.resolve(),
			startSession: () => Promise.resolve(),
		});

		expect(result).toBe(false);
	});
});

describe("process manager FULL probe retry", () => {
	test("retryWithFullProbeBudget restarts once with FULL budgets when the tiered budget died", async () => {
		const store = createStore();
		const manager = new ProcessManager(config, store, new SessionReservationTracker(store, 1));
		const session = store.register({
			id: "s1",
			mediaFileId: "file-1",
			profileId: "profile-1",
			decision: createMockPlaybackDecision({ mode: "direct-stream", formatName: "mov,mp4,m4a,3gp,3g2,mj2" }),
			inputPath: "/media/f.mp4",
			tempDir: join(root, "s1"),
		});
		const budgets: Array<{ analyzeduration: string; probesize: string }> = [];
		let startCalls = 0;
		const options = {
			sessionId: "s1",
			session,
			fullProbeRetrySessions: new Set<string>(),
			prepareSession: () => Promise.resolve(),
			startSession: (_sessionId: string, _session: typeof session, probeBudget: { analyzeduration: string; probesize: string }) => {
				startCalls += 1;
				budgets.push({ analyzeduration: probeBudget.analyzeduration, probesize: probeBudget.probesize });

				return Promise.resolve();
			},
		};

		const first = await manager.retryWithFullProbeBudget(options);

		expect(first).toBe(true);
		expect(budgets).toEqual([{ analyzeduration: "50M", probesize: "100M" }]);

		const second = await manager.retryWithFullProbeBudget(options);

		expect(second).toBe(false);
		expect(startCalls).toBe(1);
	});

	test("retryWithFullProbeBudget refuses when the format tier already is FULL", async () => {
		const store = createStore();
		const manager = new ProcessManager(config, store, new SessionReservationTracker(store, 1));
		const session = store.register({
			id: "s1",
			mediaFileId: "file-1",
			profileId: "profile-1",
			decision: createMockPlaybackDecision({ mode: "direct-stream", formatName: "mpegts" }),
			inputPath: "/media/f.ts",
			tempDir: join(root, "s1"),
		});
		let startCalls = 0;

		const result = await manager.retryWithFullProbeBudget({
			sessionId: "s1",
			session,
			fullProbeRetrySessions: new Set<string>(),
			prepareSession: () => Promise.resolve(),
			startSession: () => {
				startCalls += 1;

				return Promise.resolve();
			},
		});

		expect(result).toBe(false);
		expect(startCalls).toBe(0);
	});
});
