import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { SessionLifecycleState } from "@reelvault/sdk/common";

import { systemSettingsStore } from "@/config/system-settings.store";
import { pluginEventBus } from "@/system/extensions/plugin.events";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { insertProfiles, insertUsers, selectPlaybackProgress, updateMediaFileDuration } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { HeartbeatService } from "./heartbeat.service";
import { playbackProgressService } from "./playback-progress.service";

const order: string[] = [];
const db = useTestDatabase();

function createService(
	options: {
		progressWriteFails?: boolean;
		failFirstWrite?: boolean;
		sessionState?: { state: SessionLifecycleState; generation: number };
		transition?: "paused" | "resumed";
		activeSessionCount?: () => number;
		isSessionActive?: (sessionId: string) => boolean;
		registerSessionEndFlush?: (flush: (sessionId: string) => Promise<void>) => () => void;
	} = {},
) {
	let writeAttempts = 0;
	let sessionChecks = 0;
	const calls = {
		keptAlive: [] as string[],
		progressUpdates: [] as Array<{ fileId: string; progress: unknown; profileId: string | undefined }>,
		sessionEvents: [] as Array<{ sessionId: string; event: string; payload: unknown }>,
		positions: [] as Array<{ sessionId: string; position: number | undefined; paused: boolean | null }>,
	};
	let nowMs = 0;
	const service = new HeartbeatService({
		requireSession: () => ({ mediaFileId: "file-1", profileId: "profile-1" }),
		keepAlive: (sessionId) => {
			calls.keptAlive.push(sessionId);
		},
		getSessionState: () => options.sessionState ?? { state: "active", generation: 1 },
		updatePlaybackProgress: (fileId, progress, profileId) => {
			writeAttempts++;
			if (options.progressWriteFails || (options.failFirstWrite && writeAttempts === 1))
				return Promise.reject(new Error("progress write failed"));

			calls.progressUpdates.push({ fileId, progress, profileId });
			order.push("progress");

			return Promise.resolve({ success: true });
		},
		sendSessionEvent: (sessionId, event, payload) => {
			calls.sessionEvents.push({ sessionId, event, payload });
		},
		recordPosition: (sessionId, position, paused) => {
			calls.positions.push({ sessionId, position, paused });

			return options.transition;
		},
		publishTransition: (event, payload) => {
			if (event === "playback.paused") pluginEventBus.publish("playback.paused", payload);
			else pluginEventBus.publish("playback.resumed", payload);
		},
		now: () => nowMs,
		activeSessionCount: options.activeSessionCount ?? (() => 100),
		isSessionActive: (sessionId) => {
			sessionChecks++;
			return options.isSessionActive?.(sessionId) ?? true;
		},
		registerSessionEndFlush: options.registerSessionEndFlush,
	});

	return {
		service,
		calls,
		advanceTo: (ms: number) => {
			nowMs = ms;
		},
		writeAttempts: () => writeAttempts,
		sessionChecks: () => sessionChecks,
	};
}

describe("heartbeat service", () => {
	test("keeps the session alive and returns an ok heartbeat with the session state", async () => {
		const { service, calls } = createService({ sessionState: { state: "active", generation: 3 } });

		const result = await service.execute("s1");

		expect(result.status).toBe("ok");
		expect(result.sessionId).toBe("s1");
		expect(result.state).toBe("active");
		expect(result.generation).toBe(3);
		expect(Number.isNaN(Date.parse(result.timestamp))).toBeFalse();
		expect(calls.keptAlive).toEqual(["s1"]);
		expect(calls.progressUpdates).toEqual([]);
	});

	test("reports a creating session while the first process is still starting", async () => {
		const { service } = createService({ sessionState: { state: "creating", generation: 0 } });

		const result = await service.execute("s1");

		expect(result.state).toBe("creating");
		expect(result.generation).toBe(0);
	});

	test("writes progress only for a positive finite position", async () => {
		const { service, calls } = createService();

		await service.execute("s1", { position: 120, audioStreamIndex: 1 });
		await service.execute("s1", { position: 0 });
		await service.execute("s1", { position: null });
		await service.execute("s1", { position: Number.NaN });

		expect(calls.progressUpdates).toEqual([{ fileId: "file-1", progress: { position: 120, audioStreamIndex: 1 }, profileId: "profile-1" }]);
	});

	test("a zero-position heartbeat keeps the session alive without overwriting saved progress", async () => {
		const { service, calls } = createService({ sessionState: { state: "active", generation: 2 } });

		const result = await service.execute("s1", { position: 0 });

		expect(result).toMatchObject({ status: "ok", sessionId: "s1", state: "active", generation: 2 });
		expect(calls.keptAlive).toEqual(["s1"]);
		expect(calls.progressUpdates).toEqual([]);
	});

	test("a failed progress write does not break the heartbeat", async () => {
		const { service } = createService({ progressWriteFails: true });

		const result = await service.execute("s1", { position: 10 });

		expect(result.status).toBe("ok");
	});

	test("emits playback:session:progress event when position or isPaused is provided", async () => {
		const { service, calls } = createService();

		await service.execute("s1", { position: 45, duration: 120, isPaused: false });

		expect(calls.sessionEvents).toEqual([
			{
				sessionId: "s1",
				event: "playback:session:progress",
				payload: { sessionId: "s1", position: 45, duration: 120, isPaused: false },
			},
		]);
	});
});

describe("playback pause and resume events", () => {
	const unsubscribers: Array<() => void> = [];
	const received: Array<{ event: string; payload: unknown }> = [];

	beforeEach(() => {
		order.length = 0;
		received.length = 0;
		unsubscribers.push(
			pluginEventBus.on("test", "playback.paused", (payload) => {
				received.push({ event: "playback.paused", payload });
				order.push("event");
			}),
			pluginEventBus.on("test", "playback.resumed", (payload) => {
				received.push({ event: "playback.resumed", payload });
				order.push("event");
			}),
		);
	});

	afterEach(() => {
		for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
	});

	test("publishes playback.paused with the ids and position after the progress write", async () => {
		const { service, calls } = createService({ transition: "paused" });

		await service.execute("s-pause", { position: 42, isPaused: true }, "user-9");

		expect(received).toEqual([
			{
				event: "playback.paused",
				payload: expect.objectContaining({
					sessionId: "s-pause",
					mediaFileId: "file-1",
					profileId: "profile-1",
					userId: "user-9",
					position: 42,
					payloadVersion: 1,
				}),
			},
		]);
		expect(order).toEqual(["progress", "event"]);
		expect(calls.positions).toEqual([{ sessionId: "s-pause", position: 42, paused: true }]);
	});

	test("publishes playback.resumed with an isAutomated flag when the command carries one", async () => {
		const { service } = createService({ transition: "resumed" });

		await service.execute("s-resume", { position: 77, isPaused: false, isAutomated: true });

		expect(received).toEqual([
			{
				event: "playback.resumed",
				payload: expect.objectContaining({
					sessionId: "s-resume",
					mediaFileId: "file-1",
					profileId: "profile-1",
					position: 77,
					isAutomated: true,
				}),
			},
		]);
	});

	test("does not publish a transition when the pause state did not change", async () => {
		const { service } = createService();

		await service.execute("s-steady", { position: 10, isPaused: false });

		expect(received).toEqual([]);
	});

	test("does not publish a transition when the progress write failed", async () => {
		const { service } = createService({ transition: "paused", progressWriteFails: true });

		await service.execute("s-failed", { position: 10, isPaused: true });

		expect(received).toEqual([]);
	});
});

describe("heartbeat progress persistence throttle", () => {
	test("coalesces three heartbeats at 0/10/20 s into one write and three realtime frames", async () => {
		const { service, calls, advanceTo } = createService();

		const samples = [
			[0, 10],
			[10, 20],
			[20, 30],
		] as const;
		for (const [seconds, position] of samples) {
			advanceTo(seconds * 1000);
			await service.execute("s-throttle", { position, duration: 1000 });
		}

		expect(calls.progressUpdates.map((call) => call.progress)).toEqual([{ position: 10, duration: 1000 }]);
		expect(calls.sessionEvents.map((call) => call.payload)).toEqual([
			{ sessionId: "s-throttle", position: 10, duration: 1000 },
			{ sessionId: "s-throttle", position: 20, duration: 1000 },
			{ sessionId: "s-throttle", position: 30, duration: 1000 },
		]);
	});

	test("persists the next position when the 30 s window closes", async () => {
		const { service, calls, advanceTo } = createService();

		advanceTo(0);
		await service.execute("s-window", { position: 10 });
		advanceTo(10_000);
		await service.execute("s-window", { position: 20 });
		advanceTo(30_000);
		await service.execute("s-window", { position: 30 });

		expect(calls.progressUpdates.map((call) => call.progress)).toEqual([{ position: 10 }, { position: 30 }]);
	});

	test("a pause heartbeat writes its position immediately", async () => {
		const { service, calls, advanceTo } = createService({ transition: "paused" });

		advanceTo(0);
		await service.execute("s-pause-write", { position: 10 });
		advanceTo(10_000);
		await service.execute("s-pause-write", { position: 20, isPaused: true });

		expect(calls.progressUpdates.map((call) => call.progress)).toEqual([{ position: 10 }, { position: 20, isPaused: true }]);
	});

	test("a seek discontinuity writes immediately", async () => {
		const { service, calls, advanceTo } = createService();

		advanceTo(0);
		await service.execute("s-seek", { position: 100 });
		advanceTo(10_000);
		await service.execute("s-seek", { position: 20 });

		expect(calls.progressUpdates.map((call) => call.progress)).toEqual([{ position: 100 }, { position: 20 }]);
	});

	test("100 sessions at a 10 s cadence write 200 progress rows per minute, not 600", async () => {
		const { service, calls, advanceTo } = createService();

		for (const seconds of [0, 10, 20, 30, 40, 50]) {
			advanceTo(seconds * 1000);
			await Promise.all(
				Array.from({ length: 100 }, (_, index) => service.execute(`session-${index}`, { position: seconds + 10, duration: 1000 })),
			);
		}

		expect(calls.sessionEvents).toHaveLength(600);
		expect(calls.progressUpdates).toHaveLength(200);
	});

	test("a failed write is retried by the next heartbeat, not after another window", async () => {
		const { service, calls, advanceTo, writeAttempts } = createService({ failFirstWrite: true });

		advanceTo(0);
		await service.execute("s-retry", { position: 10 });
		advanceTo(10_000);
		await service.execute("s-retry", { position: 20 });

		expect(writeAttempts()).toBe(2);
		expect(calls.progressUpdates).toEqual([{ fileId: "file-1", progress: { position: 20 }, profileId: "profile-1" }]);
	});

	test("a rejected eviction does not spin the heartbeat when pending exceeds live sessions", async () => {
		const { service } = createService({ progressWriteFails: true, activeSessionCount: () => 0 });

		await service.execute("s-one", { position: 10 });
		const second = service.execute("s-two", { position: 20 });
		const result = await Promise.race([
			second,
			new Promise<never>((_resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("heartbeat eviction loop did not stop")), 1_000);
				timer.unref();
			}),
		]);

		expect(result).toMatchObject({ status: "ok", sessionId: "s-two" });
	});

	test("session liveness is checked once per prune window, not on every heartbeat", async () => {
		const { service, advanceTo, sessionChecks } = createService();

		for (let seconds = 0; seconds < 300; seconds += 10) {
			advanceTo(seconds * 1000);
			await Promise.all(Array.from({ length: 10 }, (_, index) => service.execute(`s-${index}`, { position: seconds / 10 + 10 })));
		}

		// 10 sessions scanned once per 30 s window: ~100 checks, not one per heartbeat (3,000).
		expect(sessionChecks()).toBeLessThan(1_000);
	});
});

describe("heartbeat pending pruning", () => {
	test("evicts the oldest pending session first, skipping the current one", async () => {
		const { service, calls, advanceTo } = createService({ activeSessionCount: () => 1, isSessionActive: () => true });

		advanceTo(0);
		// The current session is the OLDEST pending entry, so an eviction that ignored the
		// current-session guard would flush it first and the expected order below would change.
		await service.execute("s-new", { position: 30 });
		await service.execute("s-old", { position: 10 });
		await service.execute("s-mid", { position: 20 });

		advanceTo(40_000);
		await service.execute("s-new", { position: 40 });

		const positions = calls.progressUpdates.map((update) => (update.progress as { position?: number }).position);
		// The first three writes are the sessions' own heartbeats; the prune then flushes
		// the two non-current sessions in insertion order before the current one writes.
		expect(positions.slice(3)).toEqual([10, 20, 40]);
	});
});

async function seedFile(): Promise<string> {
	await insertUsers(db.client(), { id: "user-1", name: "Alice", email: "alice@example.test", emailVerified: true });
	await insertProfiles(db.client(), { id: "profile-1", userId: "user-1", name: "Main" });
	const fileId = await insertMovieMediaFile(db.client(), "/media/movie-1/movie.mkv", "movie-1");
	await updateMediaFileDuration(db.client(), fileId, 1000);

	return fileId;
}

function createRealService(fileId: string, onSessionEnd?: (flush: (sessionId: string) => Promise<void>) => void) {
	let nowMs = 0;
	const service = new HeartbeatService({
		requireSession: () => ({ mediaFileId: fileId, profileId: "profile-1" }),
		keepAlive: () => {
			// no-op in a unit test
		},
		getSessionState: () => ({ state: "active", generation: 1 }),
		updatePlaybackProgress: (progressFileId, body, profileId, context) =>
			playbackProgressService.updatePlaybackProgress(progressFileId, body, profileId, context),
		sendSessionEvent: () => {
			// no-op in a unit test
		},
		now: () => nowMs,
		activeSessionCount: () => 1,
		isSessionActive: () => true,
		registerSessionEndFlush: onSessionEnd
			? (flush) => {
					onSessionEnd(flush);
					return () => {
						// no unsubscribe needed in a unit test
					};
				}
			: undefined,
	});

	return {
		service,
		advanceTo: (ms: number) => {
			nowMs = ms;
		},
	};
}

async function storedPositions(): Promise<number[]> {
	return (await selectPlaybackProgress(db.client())).map((row) => row.position);
}

/** Real database assertions: the throttle must not lose the latest resume position. */
describe("heartbeat progress persistence with the real progress service", () => {
	test("the stored resume point lags by at most one 30 s window", async () => {
		const fileId = await seedFile();
		const { service, advanceTo } = createRealService(fileId);

		advanceTo(0);
		await service.execute("s-db", { position: 90, duration: 1000 });
		expect(await storedPositions()).toEqual([90]);
		advanceTo(10_000);
		await service.execute("s-db", { position: 100, duration: 1000 });
		expect(await storedPositions()).toEqual([90]);
		advanceTo(20_000);
		await service.execute("s-db", { position: 110, duration: 1000 });
		expect(await storedPositions()).toEqual([90]);
		advanceTo(30_000);
		await service.execute("s-db", { position: 120, duration: 1000 });
		expect(await storedPositions()).toEqual([120]);
	});

	test("a completed transition is persisted without waiting for the window", async () => {
		const fileId = await seedFile();
		const { service, advanceTo } = createRealService(fileId);

		advanceTo(0);
		await service.execute("s-complete", { position: 100, duration: 1000 });
		advanceTo(10_000);
		await service.execute("s-complete", { position: 900, duration: 1000 });

		const rows = await selectPlaybackProgress(db.client());
		expect(rows.map((row) => row.position)).toEqual([900]);
		expect(rows.map((row) => row.completed)).toEqual([true]);
	});
});

describe("heartbeat pending position flush", () => {
	test("a session end flushes the last pending position and clears it", async () => {
		const fileId = await seedFile();
		let onEnd: ((sessionId: string) => Promise<void>) | undefined;
		const { service, advanceTo } = createRealService(fileId, (flush) => {
			onEnd = flush;
		});

		advanceTo(0);
		await service.execute("s-end", { position: 90, duration: 1000 });
		advanceTo(10_000);
		await service.execute("s-end", { position: 100, duration: 1000 });
		expect(await storedPositions()).toEqual([90]);

		await onEnd?.("s-end");
		expect(await storedPositions()).toEqual([100]);

		await service.flushSession("s-end");
		expect(await storedPositions()).toEqual([100]);
	});

	test("shutdown flushes every pending position before the database closes", async () => {
		const fileOne = await seedFile();
		const fileTwo = await insertMovieMediaFile(db.client(), "/media/movie-2/movie.mkv", "movie-2");
		const service = new HeartbeatService({
			requireSession: (sessionId) => ({
				mediaFileId: sessionId === "s-one" ? fileOne : fileTwo,
				profileId: "profile-1",
			}),
			keepAlive: () => {
				// no-op in a unit test
			},
			getSessionState: () => ({ state: "active", generation: 1 }),
			updatePlaybackProgress: (progressFileId, body, profileId, context) =>
				playbackProgressService.updatePlaybackProgress(progressFileId, body, profileId, context),
			now: () => 0,
			activeSessionCount: () => 2,
			isSessionActive: () => true,
		});

		await service.execute("s-one", { position: 90 });
		await service.execute("s-one", { position: 95 });
		await service.execute("s-two", { position: 180 });
		await service.execute("s-two", { position: 185 });
		expect((await storedPositions()).toSorted((a, b) => a - b)).toEqual([90, 180]);

		await service.shutdown();
		expect((await storedPositions()).toSorted((a, b) => a - b)).toEqual([95, 185]);

		await service.flushAll();
		expect((await storedPositions()).toSorted((a, b) => a - b)).toEqual([95, 185]);
	});
});

describe("heartbeat shutdown flush failure", () => {
	test("shutdown rejects with the write failure as cause and stays subscribed when pending positions cannot be written", async () => {
		const failure = new Error("progress write failed");
		let failWrites = true;
		let unsubscribed = false;
		const persisted: Array<number | null | undefined> = [];
		let nowMs = 0;
		const service = new HeartbeatService({
			requireSession: () => ({ mediaFileId: "file-1", profileId: "profile-1" }),
			keepAlive: () => undefined,
			getSessionState: () => ({ state: "active", generation: 1 }),
			updatePlaybackProgress: (_fileId, body) => {
				if (failWrites) return Promise.reject(failure);

				persisted.push(body.position);

				return Promise.resolve({ success: true });
			},
			now: () => nowMs,
			activeSessionCount: () => 1,
			isSessionActive: () => true,
			registerSessionEndFlush: () => () => {
				unsubscribed = true;
			},
		});

		await service.execute("s-shutdown-fails", { position: 90 });
		nowMs = 10_000;
		await service.execute("s-shutdown-fails", { position: 95 });

		await expect(service.shutdown()).rejects.toMatchObject({
			category: "internal",
			code: "playback.progress_flush_failed",
			cause: failure,
		});
		expect(unsubscribed).toBe(false);
		expect(persisted).toEqual([]);

		failWrites = false;
		await service.flushAll();
		expect(persisted).toEqual([95]);

		await service.shutdown();
		expect(unsubscribed).toBe(true);
	});

	test("shutdown resolves when the retry pass persists the pending position", async () => {
		let failNextFlushWrite = false;
		const persisted: Array<number | null | undefined> = [];
		let nowMs = 0;
		const service = new HeartbeatService({
			requireSession: () => ({ mediaFileId: "file-1", profileId: "profile-1" }),
			keepAlive: () => undefined,
			getSessionState: () => ({ state: "active", generation: 1 }),
			updatePlaybackProgress: (_fileId, body) => {
				if (failNextFlushWrite) {
					failNextFlushWrite = false;

					return Promise.reject(new Error("progress write failed"));
				}

				persisted.push(body.position);

				return Promise.resolve({ success: true });
			},
			now: () => nowMs,
			activeSessionCount: () => 1,
			isSessionActive: () => true,
		});

		await service.execute("s-shutdown-retry", { position: 90 });
		nowMs = 10_000;
		await service.execute("s-shutdown-retry", { position: 100 });
		failNextFlushWrite = true;

		await expect(service.shutdown()).resolves.toBeUndefined();
		expect(persisted).toEqual([90, 100]);
	});
});

describe("heartbeat timing settings", () => {
	afterEach(() => systemSettingsStore.clearRuntimeValues());

	test("waits for the configured window before persisting the next position", async () => {
		systemSettingsStore.setRuntimeValue("playback.progressPersistWindowMs", 60_000);
		const { service, calls, advanceTo } = createService();

		advanceTo(0);
		await service.execute("s-window-setting", { position: 10 });
		advanceTo(30_000);
		await service.execute("s-window-setting", { position: 20 });
		advanceTo(60_000);
		await service.execute("s-window-setting", { position: 30 });

		expect(calls.progressUpdates.map((call) => call.progress)).toEqual([{ position: 10 }, { position: 30 }]);
	});

	test("a smaller discontinuity bound turns a modest jump into an immediate write", async () => {
		systemSettingsStore.setRuntimeValue("playback.positionDiscontinuitySeconds", 5);
		const { service, calls, advanceTo } = createService();

		advanceTo(0);
		await service.execute("s-jump-setting", { position: 100 });
		advanceTo(1_000);
		await service.execute("s-jump-setting", { position: 110 });

		expect(calls.progressUpdates.map((call) => call.progress)).toEqual([{ position: 100 }, { position: 110 }]);
	});

	test("a larger backward tolerance keeps a small rewind inside the persist window", async () => {
		systemSettingsStore.setRuntimeValue("playback.backwardPositionToleranceSeconds", 20);
		const { service, calls, advanceTo } = createService();

		advanceTo(0);
		await service.execute("s-back-setting", { position: 100 });
		advanceTo(1_000);
		await service.execute("s-back-setting", { position: 90 });

		expect(calls.progressUpdates.map((call) => call.progress)).toEqual([{ position: 100 }]);
	});
});

describe("heartbeat flush racing a newer heartbeat", () => {
	test("keeps the newer resume position when an earlier flush write fails", async () => {
		const persisted: Array<number | null | undefined> = [];
		let failInFlightWrite: (() => void) | undefined;
		let nowMs = 0;
		const service = new HeartbeatService({
			requireSession: () => ({ mediaFileId: "file-1", profileId: "profile-1" }),
			keepAlive: () => undefined,
			getSessionState: () => ({ state: "active", generation: 1 }),
			updatePlaybackProgress: (_fileId, body) => {
				if (body.position === 110 && !failInFlightWrite) {
					return new Promise<{ success: true }>((_resolve, reject) => {
						failInFlightWrite = () => reject(new Error("progress write failed"));
					});
				}
				persisted.push(body.position);

				return Promise.resolve({ success: true });
			},
			now: () => nowMs,
			activeSessionCount: () => 1,
			isSessionActive: () => true,
		});

		nowMs = 0;
		await service.execute("s-race", { position: 100 });
		nowMs = 1_000;
		await service.execute("s-race", { position: 110 });
		const flush = service.flushSession("s-race");
		nowMs = 2_000;
		await service.execute("s-race", { position: 120 });
		failInFlightWrite?.();
		await flush;
		await service.flushSession("s-race");

		expect(persisted.at(-1)).toBe(120);
	});
});
