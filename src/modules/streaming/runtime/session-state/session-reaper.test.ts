import { describe, expect, test } from "bun:test";

import { spawn } from "bun";

import { MINUTE } from "@/config/server/server.constants";
import { systemResourcesService } from "@/config/system-resources.service";
import { SessionSeeker } from "@/modules/streaming/seeking/session.seeker";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";

import { stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { createMockPlaybackDecision } from "../../../../../tests/helpers/streaming.helper";
import { SessionReservationTracker } from "./session-reservation.tracker";
import { type AuthSessionSweepResult, SessionReaper } from "./session.reaper";
import { SessionStore } from "./session.store";

/** Lets the reaper's detached sweep tasks (synchronous SQLite under the hood) run to completion. */
async function flushDetachedTasks(): Promise<void> {
	for (let turn = 0; turn < 10; turn++) await Promise.resolve();
}

function registration(store: SessionStore, id: string) {
	store.register({
		id,
		mediaFileId: `file-${id}`,
		profileId: "profile-1",
		decision: createMockPlaybackDecision({ mode: "transcode", videoTranscode: true, audioTranscode: false, reason: "test" }),
		inputPath: `/media/${id}.mkv`,
		tempDir: `/tmp/none/${id}`,
	});
}

function createReaper(releaseExpiredAuthSessions?: (now: number) => Promise<AuthSessionSweepResult>) {
	const store = new SessionStore();
	const reservations = new SessionReservationTracker(store, 5);
	const implicitSeekInvalidations: string[] = [];
	const reaper = new SessionReaper({
		store,
		reservations,
		processManager: {
			removeTempDirectory: async () => {
				/* intentionally empty */
			},
		},
		playlistFiles: {
			invalidate: () => {
				/* intentionally empty */
			},
			clear: () => {
				/* intentionally empty */
			},
		},
		seeker: new SessionSeeker(store, 1, async () => 0),
		playlistWaiter: {
			invalidate: () => {
				/* intentionally empty */
			},
			clear: () => {
				/* intentionally empty */
			},
		},
		softwareFallbackSessions: new Set<string>(),
		implicitSeek: {
			invalidate: (id) => {
				implicitSeekInvalidations.push(id);
			},
		},
		...(releaseExpiredAuthSessions ? { releaseExpiredAuthSessions } : {}),
	});

	return { reaper, store, reservations, implicitSeekInvalidations };
}

describe("session reaper", () => {
	test("finalizeRelease cleans all state and records a terminated session", async () => {
		const { reaper, store, reservations, implicitSeekInvalidations } = createReaper();
		registration(store, "s1");
		store.setSessionOperation("s1", "op-1");
		reservations.reserve("s1", "user-1");
		const proc = spawn(["sleep", "100"]);
		store.attachProcess("s1", proc, 0);

		const cancelledOperations: string[] = [];
		const ended: unknown[] = [];
		await reaper.finalizeRelease(
			"s1",
			"admin-stop",
			{ tempRootDir: "/tmp/none" },
			{
				cancelOperation: (operationId) => {
					cancelledOperations.push(operationId);

					return Promise.resolve();
				},
				onSessionStarted: () => {
					/* intentionally empty */
				},
				onSessionEnded: (session) => ended.push(session),
			},
		);

		expect(cancelledOperations).toEqual(["op-1"]);
		expect(store.has("s1")).toBe(false);
		expect(reservations.reservedCount).toBe(0);
		expect(store.getTerminatedSession("s1")?.reason).toBe("admin-stop");
		expect(store.isProfileTerminatedRecently("profile-1", "file-s1", 1_000)).toEqual({ reason: "admin-stop" });
		expect(ended).toEqual([
			{
				sessionId: "s1",
				mediaFileId: "file-s1",
				profileId: "profile-1",
				reason: "admin-stop",
				startedAt: expect.any(Number),
				operationId: "op-1",
				playedSeconds: 0,
				furthestPositionSeconds: 0,
				durationSeconds: null,
			},
		]);
		expect(implicitSeekInvalidations).toEqual(["s1"]);
	});

	test("finalizeRelease reports the media time the heartbeats showed as played", async () => {
		const { reaper, store } = createReaper();
		registration(store, "s1");
		store.attachProcess("s1", spawn(["sleep", "100"]), 0);
		store.recordPlayedPosition("s1", 10, false, 1_000);
		store.recordPlayedPosition("s1", 25, false, 16_000);
		// A paused heartbeat: the position does not move, so no media time is added.
		store.recordPlayedPosition("s1", 25, true, 26_000);

		const ended: unknown[] = [];
		await reaper.finalizeRelease(
			"s1",
			"client-stop",
			{ tempRootDir: "/tmp/none" },
			{
				cancelOperation: async () => {
					/* intentionally empty */
				},
				onSessionStarted: () => {
					/* intentionally empty */
				},
				onSessionEnded: (session) => ended.push(session),
			},
		);

		expect(ended).toEqual([expect.objectContaining({ playedSeconds: 15, furthestPositionSeconds: 25 })]);
	});

	test("the inactivity timer releases an active session that stopped receiving client contact", async () => {
		const { reaper, store } = createReaper();
		registration(store, "s1");
		store.attachProcess("s1", spawn(["sleep", "100"]), 0);
		const session = store.get("s1");
		if (!session) throw new Error("test setup did not register the session");
		session.lastActivity = Date.now() - 61_000;

		const released = Promise.withResolvers<{ sessionId: string; reason: string }>();
		reaper.startInactivityTimer({ inactivityTimeout: () => 60_000, cleanupInterval: 5 }, (sessionId, reason) => {
			released.resolve({ sessionId, reason });

			return Promise.resolve("released");
		});

		try {
			expect(await released.promise).toEqual({ sessionId: "s1", reason: "inactivity-timeout" });
		} finally {
			await reaper.shutdown(async () => "released");
		}
	});
});

describe("session reaper: auth session sweep", () => {
	test("without a tracked auth session the sweep re-checks every tick", async () => {
		const observed: number[] = [];
		const { reaper, store } = createReaper((now) => {
			observed.push(now);

			return Promise.resolve({ released: 0, nextCheckAt: null });
		});
		registration(store, "s1");
		const now = 1_800_000_000_000;

		reaper.runReaperTick(now, { inactivityTimeout: () => 60_000 }, async () => "released");
		await flushDetachedTasks();
		reaper.runReaperTick(now + 10_000, { inactivityTimeout: () => 60_000 }, async () => "released");
		await flushDetachedTasks();

		expect(observed).toEqual([now, now + 10_000]);
	});

	test("auth sweeps are paced to once a minute while no tracked expiry is due", async () => {
		const observed: number[] = [];
		const { reaper, store } = createReaper((now) => {
			observed.push(now);

			return Promise.resolve({ released: 0, nextCheckAt: now + 5 * MINUTE });
		});
		registration(store, "s1");
		const start = 1_800_000_000_000;
		const config = { inactivityTimeout: () => 60_000 };

		reaper.runReaperTick(start, config, async () => "released");
		await flushDetachedTasks();
		// Inside the minute and before the tracked expiry: no second DB read.
		reaper.runReaperTick(start + 10_000, config, async () => "released");
		await flushDetachedTasks();
		expect(observed).toEqual([start]);

		// The fallback minute re-checks even though the tracked expiry is far away.
		reaper.runReaperTick(start + 61_000, config, async () => "released");
		await flushDetachedTasks();
		expect(observed).toEqual([start, start + 61_000]);
	});

	test("a tick at the tracked expiry sweeps immediately, before the fallback minute", async () => {
		const observed: number[] = [];
		const { reaper, store } = createReaper((now) => {
			observed.push(now);

			return Promise.resolve({ released: 0, nextCheckAt: now + 30_000 });
		});
		registration(store, "s1");
		const start = 1_800_000_000_000;
		const config = { inactivityTimeout: () => 60_000 };

		reaper.runReaperTick(start, config, async () => "released");
		await flushDetachedTasks();
		reaper.runReaperTick(start + 10_000, config, async () => "released");
		await flushDetachedTasks();
		expect(observed).toEqual([start]);

		// Exactly at the tracked moment, not at the next minute boundary.
		reaper.runReaperTick(start + 30_000, config, async () => "released");
		await flushDetachedTasks();
		expect(observed).toEqual([start, start + 30_000]);
	});

	test("a failed auth sweep is retried on the next tick, not after the fallback minute", async () => {
		const start = 1_800_000_000_000;
		let calls = 0;
		const { reaper, store } = createReaper(() => {
			calls++;
			if (calls === 1) return Promise.resolve({ released: 0, nextCheckAt: start + 5 * MINUTE });
			if (calls === 2) return Promise.reject(new Error("database unavailable"));

			return Promise.resolve({ released: 0, nextCheckAt: Number.POSITIVE_INFINITY });
		});
		registration(store, "s1");
		const config = { inactivityTimeout: () => 60_000 };

		reaper.runReaperTick(start, config, async () => "released");
		await flushDetachedTasks();
		// The fallback minute dispatches again; this sweep fails.
		reaper.runReaperTick(start + MINUTE, config, async () => "released");
		await flushDetachedTasks();
		// The failed sweep's unknown state must be retried at once even though the
		// last successful sweep tracked a far-away expiry.
		reaper.runReaperTick(start + MINUTE + 10_000, config, async () => "released");
		await flushDetachedTasks();

		expect(calls).toBe(3);
	});
});

describe("session reaper idle ticks", () => {
	const noRelease = async (): Promise<string> => "released";

	test("an empty store skips the inactivity and reservation scans", () => {
		const { reaper, store } = createReaper();
		const reservations = stubMethod(store, "findStaleReservations", () => []);
		let timeoutReads = 0;
		const config = {
			inactivityTimeout: () => {
				timeoutReads++;

				return 60_000;
			},
		};

		try {
			reaper.runReaperTick(Date.now(), config, noRelease);

			expect(timeoutReads).toBe(0);
			expect(reservations.calls).toHaveLength(0);
		} finally {
			reservations.restore();
		}
	});

	test("the terminated sweep waits a minute after the last termination", async () => {
		const { reaper, store } = createReaper();
		registration(store, "s1");
		const callbacks = {
			cancelOperation: async (): Promise<void> => {
				/* intentionally empty */
			},
			onSessionStarted: (): void => {
				/* intentionally empty */
			},
			onSessionEnded: (): void => {
				/* intentionally empty */
			},
		};
		await reaper.finalizeRelease("s1", "client-stop", { tempRootDir: "/tmp/none" }, callbacks);
		const terminatedAt = Date.now();
		const sweeps = stubMethod(store, "cleanupTerminatedSessions", () => {
			/* intentionally empty */
		});
		const config = { inactivityTimeout: () => 60_000 };

		try {
			reaper.runReaperTick(terminatedAt + 30_000, config, noRelease);
			expect(sweeps.calls).toHaveLength(0);

			reaper.runReaperTick(terminatedAt + 61_000, config, noRelease);
			expect(sweeps.calls).toHaveLength(1);
		} finally {
			sweeps.restore();
		}
	});
});

describe("session reaper: reservation deadline", () => {
	test("a session that attaches a process while the reaper waits is kept", async () => {
		const { reaper, store } = createReaper();
		registration(store, "s1");
		const createdAt = store.get("s1")?.createdAt ?? 0;

		const scaledDeadline = stubMethod(systemResourcesService, "scaledTimeoutMs", () => 60_000);
		const operations = Promise.withResolvers<Set<string>>();
		const activeOperations = stubMethod(workerJobRepository, "findActiveOperations", () => operations.promise);
		const released: string[] = [];

		try {
			reaper.runReaperTick(createdAt + 60_001, { inactivityTimeout: () => 60_000 }, (sessionId, reason, shouldRelease) => {
				if (store.claimRelease(sessionId, shouldRelease)) released.push(`${sessionId}:${reason}`);

				return Promise.resolve("released");
			});

			// The reaper is suspended on its worker-operations read; the process attaches meanwhile.
			store.attachProcess("s1", spawn(["true"]), 0);
			operations.resolve(new Set());
			for (let turn = 0; turn < 10; turn++) await Promise.resolve();

			expect(store.get("s1")?.state).toBe("active");
			expect(released).toEqual([]);
		} finally {
			activeOperations.restore();
			scaledDeadline.restore();
		}
	});
});

describe("session reaper: never-started session", () => {
	test("finalizeRelease of a never-started session skips the ended lifecycle event", async () => {
		const { reaper, store } = createReaper();
		registration(store, "s1");

		const ended: unknown[] = [];
		await reaper.finalizeRelease(
			"s1",
			"reservation-deadline",
			{ tempRootDir: "/tmp/none" },
			{
				cancelOperation: async () => {
					/* intentionally empty */
				},
				onSessionStarted: () => {
					/* intentionally empty */
				},
				onSessionEnded: (session) => ended.push(session),
			},
		);

		expect(store.has("s1")).toBe(false);
		expect(ended).toEqual([]);
	});

	test("finalizeRelease survives a missing entry (already discarded)", async () => {
		const { reaper } = createReaper();

		await expect(
			reaper.finalizeRelease(
				"ghost",
				"shutdown",
				{ tempRootDir: "/tmp/none" },
				{
					cancelOperation: async () => {
						/* intentionally empty */
					},
					onSessionStarted: () => {
						/* intentionally empty */
					},
					onSessionEnded: () => {
						/* intentionally empty */
					},
				},
			),
		).resolves.toBeUndefined();
	});

	test("shutdown releases every tracked session and clears the state", async () => {
		const { reaper, store, reservations } = createReaper();
		registration(store, "s1");
		registration(store, "s2");
		reservations.reserve("s1", "user-1");
		reservations.reserve("s2", "user-1");
		expect(reservations.reservedCount).toBe(2);

		const released: Array<{ sessionId: string; reason: string }> = [];
		await reaper.shutdown((sessionId, reason) => {
			released.push({ sessionId, reason });

			return Promise.resolve("released");
		});

		expect(released).toEqual([
			{ sessionId: "s1", reason: "shutdown" },
			{ sessionId: "s2", reason: "shutdown" },
		]);
		expect(store.values()).toHaveLength(0);
		expect(reservations.reservedCount).toBe(0);
	});
});
