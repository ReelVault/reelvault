import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { HOUR, MINUTE } from "@/config/server/server.constants";
import { systemSettingsStore } from "@/config/system-settings.store";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";
import { serverRescueService } from "@/system/server-rescue.service";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { suppressWatcherPath } from "@/utils/filesystem/watcher-write-suppression.utils";

import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import {
	deleteLibraryPath,
	insertLibraries,
	insertLibraryPaths,
	insertWorkerOperations,
	updateLibraryPathPath,
} from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { type LibraryWatcherClock, LibraryWatcherService, type WatcherFailureInfo } from "./library-watcher.service";

const db = useTestDatabase();
const CLOCK_START = Date.parse("2026-01-01T00:00:00.000Z");
const stubs: MethodStub[] = [];

beforeEach(async () => {
	await insertLibraries(db.client(), [
		{ id: "lib-1", name: "Movies", type: "movies" },
		{ id: "lib-2", name: "Shows", type: "tv_shows" },
	]);
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	// The settings store is process-global — never leak overrides into other test files.
	systemSettingsStore.clearRuntimeValues();
});

/** Virtual time: timers run in due order; `advance` awaits each callback
 * (fireScan) so the state machine settles deterministically. */
class ManualClock implements LibraryWatcherClock<number> {
	private seq = 0;
	private readonly timers = new Map<number, { at: number; fn: () => unknown }>();
	private currentTime = CLOCK_START;

	now(): number {
		return this.currentTime;
	}

	setTimeout(callback: () => unknown, ms: number): number {
		const id = ++this.seq;
		this.timers.set(id, { at: this.currentTime + Math.max(0, ms), fn: callback });

		return id;
	}

	clearTimeout(timer: number): void {
		this.timers.delete(timer);
	}

	get scheduledCount(): number {
		return this.timers.size;
	}

	async advance(ms: number): Promise<void> {
		const target = this.currentTime + ms;
		for (;;) {
			let nextId: number | undefined;
			let nextAt = Number.POSITIVE_INFINITY;
			for (const [id, timer] of this.timers) {
				if (timer.at <= target && timer.at < nextAt) {
					nextAt = timer.at;
					nextId = id;
				}
			}

			if (nextId === undefined) break;

			this.currentTime = Math.max(this.currentTime, nextAt);
			const timer = this.timers.get(nextId);
			this.timers.delete(nextId);
			await timer?.fn();
		}

		this.currentTime = target;
	}
}

interface ScanCall {
	libraryId: string;
	pathId: string;
}

interface Harness {
	service: LibraryWatcherService;
	clock: ManualClock;
	scanCalls: ScanCall[];
	changedPathScans: Array<string[] | undefined>;
	notifierCalls: WatcherFailureInfo[];
	cleanup(): void;
}

/** State-machine harness: no real fs watchers — events are fed via handleFsEvent. */
function createHarness(options: { cooldownSeconds?: number; rescue?: () => boolean } = {}): Harness {
	const clock = new ManualClock();
	const notifierCalls: WatcherFailureInfo[] = [];
	const service = new LibraryWatcherService(clock, (failure) => {
		notifierCalls.push(failure);

		return Promise.resolve();
	});
	const scanCalls: ScanCall[] = [];
	const changedPathScans: Array<string[] | undefined> = [];
	service.registerScanner((libraryId, pathId, changedPaths) => {
		scanCalls.push({ libraryId, pathId });
		changedPathScans.push(changedPaths);

		return Promise.resolve({ success: true, operationId: "op-1", status: "pending" });
	});

	if (options.rescue) stubs.push(stubMethod(serverRescueService, "isThrottling", options.rescue));

	systemSettingsStore.setRuntimeValue("scanning.autoWatcherEnabled", true);
	systemSettingsStore.setRuntimeValue("scanning.autoWatcherDelaySeconds", 2);
	systemSettingsStore.setRuntimeValue("scanning.autoWatcherCooldownSeconds", options.cooldownSeconds ?? 0);

	return {
		service,
		clock,
		scanCalls,
		changedPathScans,
		notifierCalls,
		cleanup() {
			service.shutdown();
			systemSettingsStore.clearRuntimeValues();
		},
	};
}

function emitEvent(service: LibraryWatcherService, libraryId = "lib-1", pathId = "path-1"): void {
	service.handleFsEvent(libraryId, pathId, "/media/movies", "change", "video.mp4");
}

async function addLibraryPath(id: string, libraryId: string, path: string): Promise<void> {
	await insertLibraryPaths(db.client(), { id, libraryId, stableKey: id, path });
}

async function recordLibraryScan(libraryId: string, at: number): Promise<void> {
	await insertWorkerOperations(db.client(), {
		type: "library-scanning",
		status: "completed",
		referenceType: "library",
		referenceId: libraryId,
		createdAt: new Date(at),
	});
}

describe("LibraryWatcherService real-time events", () => {
	test("debounces rapid events and fires exactly one scan after the quiet period", async () => {
		const { service, clock, scanCalls, cleanup } = createHarness();
		try {
			emitEvent(service);
			expect(scanCalls.length).toBe(0);

			// Events inside the debounce window push the scan back: the first event's
			// deadline (2000 ms) must not fire it while the later events are still arriving.
			await clock.advance(1500);
			emitEvent(service);
			emitEvent(service);

			await clock.advance(1999);
			expect(scanCalls.length).toBe(0);

			await clock.advance(1);
			expect(scanCalls).toEqual([{ libraryId: "lib-1", pathId: "path-1" }]);
		} finally {
			cleanup();
		}
	});

	test("cooldown collapses quiet-gap triggers into one scan per window, with a catch-up scan", async () => {
		const { service, clock, scanCalls, cleanup } = createHarness({ cooldownSeconds: 6 });
		try {
			// First batch → scan fires after the debounce; cooldown now runs 6 s.
			emitEvent(service);
			await clock.advance(2000);
			expect(scanCalls.length).toBe(1);

			// Second batch: debounce fires at t=4000, but the scan is held until
			// the cooldown from t=2000 expires — re-armed, not dropped.
			emitEvent(service);
			await clock.advance(2000);
			expect(scanCalls.length).toBe(1);
			expect(service.getPendingTimerCount()).toBe(1);

			// t=8000: cooldown expired → catch-up scan runs.
			await clock.advance(4000);
			expect(scanCalls.length).toBe(2);
			expect(service.getPendingTimerCount()).toBe(0);
		} finally {
			cleanup();
		}
	});

	test("holds scans while server rescue is throttling and fires on the next re-check after release", async () => {
		let throttling = true;
		const { service, clock, scanCalls, cleanup } = createHarness({ rescue: () => throttling });
		try {
			emitEvent(service);
			await clock.advance(2000);
			// Debounce elapsed but rescue holds the scan (re-armed every 5 s).
			expect(scanCalls.length).toBe(0);
			expect(service.getPendingTimerCount()).toBe(1);

			throttling = false;
			await clock.advance(5000);
			expect(scanCalls.length).toBe(1);
			expect(service.getPendingTimerCount()).toBe(0);
		} finally {
			cleanup();
		}
	});

	test("ignores hidden files, swap files and partial downloads", () => {
		const { service, cleanup } = createHarness();
		try {
			service.handleFsEvent("lib-1", "path-1", "/media/movies", "change", ".DS_Store");
			service.handleFsEvent("lib-1", "path-1", "/media/movies", "change", "video.mp4.tmp");
			service.handleFsEvent("lib-1", "path-1", "/media/movies", "change", "video.mp4.part");
			service.handleFsEvent("lib-1", "path-1", "/media/movies", "change", "archive.crdownload");
			service.handleFsEvent("lib-1", "path-1", "/media/movies", "change", "backup~");
			service.handleFsEvent("lib-1", "path-1", "/media/movies", "change", ".hidden/video.mp4");
			expect(service.getPendingTimerCount()).toBe(0);

			// Real media files schedule a debounce.
			emitEvent(service, "lib-1", "path-2");
			expect(service.getPendingTimerCount()).toBe(1);
		} finally {
			cleanup();
		}
	});

	test("stopWatcher drops pending scans and cooldowns for the path", async () => {
		const { service, clock, scanCalls, cleanup } = createHarness();
		try {
			emitEvent(service, "lib-1", "path-1");
			service.stopWatcher("path-1");
			expect(service.getPendingTimerCount()).toBe(0);

			await clock.advance(5000);
			expect(scanCalls.length).toBe(0);
		} finally {
			cleanup();
		}
	});
});

describe("LibraryWatcherService path failures", () => {
	test("records an unwatchable path and notifies admins once per failure episode", async () => {
		const { service, notifierCalls, cleanup } = createHarness();
		const missingPath = resolve("/non/existent/rv-watcher-test");
		await addLibraryPath("path-gone", "lib-1", missingPath);

		try {
			await service.syncWatchers();

			expect(service.getUnwatchablePaths()).toMatchObject([
				{ libraryId: "lib-1", pathId: "path-gone", path: missingPath, reason: "path_missing" },
			]);
			expect(notifierCalls).toHaveLength(1);
			expect(notifierCalls[0]?.reason).toBe("path_missing");

			// The reconcile tick retries the same failing path without re-notifying.
			await service.syncWatchers();
			expect(notifierCalls).toHaveLength(1);
		} finally {
			cleanup();
		}
	});

	test("clears the failure once the path becomes watchable again and cancels its fallback schedule", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "rv-test-watcher-recovery-"));
		const { service, clock, scanCalls, cleanup } = createHarness();
		systemSettingsStore.setRuntimeValue("scanning.watcherFallbackIntervalMinutes", 10);
		await addLibraryPath("path-1", "lib-1", "/non/existent/rv-recovery");

		try {
			await service.syncWatchers();
			expect(service.getUnwatchablePaths()).toHaveLength(1);
			expect(clock.scheduledCount).toBe(1);

			await updateLibraryPathPath(db.client(), "path-1", tempDir);
			await service.syncWatchers();

			expect(service.getUnwatchablePaths()).toEqual([]);
			expect(service.getActiveWatcherCount()).toBe(1);
			// Recovery cancels the fallback schedule.
			expect(clock.scheduledCount).toBe(0);

			await clock.advance(60 * 60_000);
			expect(scanCalls).toEqual([]);
		} finally {
			removeTreeSync(tempDir);
			cleanup();
		}
	});

	test("drops the failure when the path is removed from the library", async () => {
		const { service, cleanup } = createHarness();
		await addLibraryPath("path-gone", "lib-1", "/non/existent/rv-watcher-removed");

		try {
			await service.syncWatchers();
			expect(service.getUnwatchablePaths()).toHaveLength(1);

			await deleteLibraryPath(db.client(), "path-gone");
			await service.syncWatchers();

			expect(service.getUnwatchablePaths()).toEqual([]);
		} finally {
			cleanup();
		}
	});
});

describe("LibraryWatcherService fallback scans", () => {
	test("periodically rescans a path without a real-time watcher", async () => {
		const { service, clock, scanCalls, cleanup } = createHarness();
		systemSettingsStore.setRuntimeValue("scanning.watcherFallbackIntervalMinutes", 10);
		await addLibraryPath("path-gone", "lib-1", "/non/existent/rv-fallback");

		try {
			await service.syncWatchers();
			expect(scanCalls).toEqual([]);

			await clock.advance(10 * 60_000);
			expect(scanCalls).toEqual([{ libraryId: "lib-1", pathId: "path-gone" }]);

			// The schedule re-arms after every fallback scan.
			await clock.advance(10 * 60_000);
			expect(scanCalls).toHaveLength(2);
		} finally {
			cleanup();
		}
	});

	test("fallback scans wait out server rescue throttling", async () => {
		let throttling = true;
		const { service, clock, scanCalls, cleanup } = createHarness({ rescue: () => throttling });
		systemSettingsStore.setRuntimeValue("scanning.watcherFallbackIntervalMinutes", 10);
		await addLibraryPath("path-gone", "lib-1", "/non/existent/rv-fallback-rescue");

		try {
			await service.syncWatchers();

			await clock.advance(10 * 60_000);
			expect(scanCalls).toEqual([]);

			throttling = false;
			await clock.advance(5_000);
			expect(scanCalls).toHaveLength(1);
		} finally {
			cleanup();
		}
	});

	test("shutdown cancels the fallback schedule", async () => {
		const { service, clock, scanCalls, cleanup } = createHarness();
		systemSettingsStore.setRuntimeValue("scanning.watcherFallbackIntervalMinutes", 10);
		await addLibraryPath("path-gone", "lib-1", "/non/existent/rv-fallback-shutdown");

		try {
			await service.syncWatchers();
			expect(clock.scheduledCount).toBe(1);

			service.shutdown();
			expect(clock.scheduledCount).toBe(0);

			await clock.advance(60 * 60_000);
			expect(scanCalls).toEqual([]);
		} finally {
			cleanup();
		}
	});
});

describe("LibraryWatcherService periodic library rescan", () => {
	async function seedLibraryPaths(): Promise<void> {
		await addLibraryPath("path-1", "lib-1", "/media/a");
		await addLibraryPath("path-2", "lib-1", "/media/b");
		await addLibraryPath("path-3", "lib-2", "/media/c");
	}

	test("fires one whole-library scan per library when the interval is due, and not while every library was scanned recently", async () => {
		const { service, clock, cleanup } = createHarness();
		await seedLibraryPaths();
		const libraryScanCalls: string[] = [];
		service.registerLibraryScanner((libraryId) => {
			libraryScanCalls.push(libraryId);

			return Promise.resolve();
		});
		systemSettingsStore.setRuntimeValue("scanning.scheduledScanIntervalHours", 1);

		try {
			// No scan operations recorded yet — every library is due.
			await service.runScheduledScanIfDue();
			expect(libraryScanCalls.toSorted()).toEqual(["lib-1", "lib-2"]);

			// A recent scan of every library postpones the next rescan.
			await recordLibraryScan("lib-1", clock.now());
			await recordLibraryScan("lib-2", clock.now());
			libraryScanCalls.length = 0;
			await service.runScheduledScanIfDue();
			expect(libraryScanCalls).toEqual([]);
		} finally {
			cleanup();
		}
	});

	test("reschedules only libraries whose last scan is older than the interval", async () => {
		const { service, clock, cleanup } = createHarness();
		await seedLibraryPaths();
		const libraryScanCalls: string[] = [];
		service.registerLibraryScanner((libraryId) => {
			libraryScanCalls.push(libraryId);

			return Promise.resolve();
		});
		await recordLibraryScan("lib-1", clock.now() - 2 * HOUR);
		await recordLibraryScan("lib-2", clock.now());
		systemSettingsStore.setRuntimeValue("scanning.scheduledScanIntervalHours", 1);

		try {
			await service.runScheduledScanIfDue();
			expect(libraryScanCalls).toEqual(["lib-1"]);
		} finally {
			cleanup();
		}
	});

	test("a database failure does not surface from the detached reconcile tick", async () => {
		const { service, cleanup } = createHarness();
		await seedLibraryPaths();
		const libraryScanCalls: string[] = [];
		service.registerLibraryScanner((libraryId) => {
			libraryScanCalls.push(libraryId);

			return Promise.resolve();
		});
		stubs.push(stubMethod(workerOperationRepository, "findLatestLibraryScanTimes", () => Promise.reject(new Error("database is locked"))));
		systemSettingsStore.setRuntimeValue("scanning.scheduledScanIntervalHours", 1);

		try {
			await expect(service.runScheduledScanIfDue()).resolves.toBeUndefined();
			expect(libraryScanCalls).toEqual([]);
		} finally {
			cleanup();
		}
	});
});

describe("LibraryWatcherService periodic reconcile", () => {
	function countReconciles(): () => number {
		let calls = 0;
		const original = librariesRepository.findActiveLibraryPaths.bind(librariesRepository);
		stubs.push(
			stubMethod(librariesRepository, "findActiveLibraryPaths", () => {
				calls++;

				return original();
			}),
		);

		return () => calls;
	}

	test("a healthy watcher set gets no reconcile on steady-state ticks", async () => {
		const tempDir = mkdtempSync(join(tmpdir(), "rv-test-watcher-reconcile-"));
		const { service, cleanup } = createHarness();
		const getReconcileCount = countReconciles();
		await addLibraryPath("path-ok", "lib-1", tempDir);

		try {
			await service.syncWatchers();
			expect(service.getUnwatchablePaths()).toEqual([]);
			const baseline = getReconcileCount();

			await service.runReconcileTick();
			await service.runReconcileTick();

			expect(getReconcileCount()).toBe(baseline);
		} finally {
			removeTreeSync(tempDir);
			cleanup();
		}
	});

	test("a failed mount is retried after the five-minute gate", async () => {
		const { service, clock, cleanup } = createHarness();
		const getReconcileCount = countReconciles();
		await addLibraryPath("path-gone", "lib-1", resolve("/non/existent/rv-watcher-retry"));

		try {
			await service.syncWatchers();
			expect(service.getUnwatchablePaths()).toHaveLength(1);
			const baseline = getReconcileCount();

			await service.runReconcileTick();
			expect(getReconcileCount()).toBe(baseline + 1);

			await clock.advance(4 * MINUTE);
			await service.runReconcileTick();
			expect(getReconcileCount()).toBe(baseline + 1);

			await clock.advance(MINUTE + 1);
			await service.runReconcileTick();
			expect(getReconcileCount()).toBe(baseline + 2);
		} finally {
			cleanup();
		}
	});
});

describe("LibraryWatcherService changed-path reporting", () => {
	test("passes the concrete files of a burst to the scan trigger", async () => {
		const { service, clock, changedPathScans, scanCalls, cleanup } = createHarness();
		try {
			service.handleFsEvent("lib-1", "path-1", "/media/movies", "change", "first.mkv");
			service.handleFsEvent("lib-1", "path-1", "/media/movies", "rename", "season/second.mkv");

			await clock.advance(2000);

			expect(scanCalls).toEqual([{ libraryId: "lib-1", pathId: "path-1" }]);
			expect(changedPathScans).toEqual([["/media/movies/first.mkv", "/media/movies/season/second.mkv"]]);
		} finally {
			cleanup();
		}
	});

	test("asks for a full path scan when an event has no concrete file", async () => {
		const { service, clock, changedPathScans, cleanup } = createHarness();
		try {
			service.handleFsEvent("lib-1", "path-1", "/media/movies", "rename", null);
			service.handleFsEvent("lib-1", "path-1", "/media/movies", "change", "first.mkv");

			await clock.advance(2000);

			expect(changedPathScans).toEqual([undefined]);
		} finally {
			cleanup();
		}
	});

	test("asks for a full path scan after 257 changed files in one burst", async () => {
		const { service, clock, changedPathScans, cleanup } = createHarness();
		try {
			for (let index = 0; index < 257; index++) {
				service.handleFsEvent("lib-1", "path-1", "/media/movies", "change", `file-${index}.mkv`);
			}

			await clock.advance(2000);

			expect(changedPathScans).toEqual([undefined]);
		} finally {
			cleanup();
		}
	});
});

describe("LibraryWatcherService scan enqueue failures", () => {
	test("retries a failed scan enqueue with the same changed paths after the retry delay", async () => {
		const { service, clock, scanCalls, changedPathScans, cleanup } = createHarness();
		try {
			let calls = 0;
			service.registerScanner((libraryId, pathId, changedPaths) => {
				calls++;
				scanCalls.push({ libraryId, pathId });
				changedPathScans.push(changedPaths);
				if (calls === 1) return Promise.reject(new Error("enqueue failed"));

				return Promise.resolve({ success: true, operationId: "op-1", status: "pending" });
			});

			service.handleFsEvent("lib-1", "path-1", "/media/movies", "change", "video.mp4");
			await clock.advance(2000);
			expect(scanCalls).toHaveLength(1);
			expect(service.getPendingTimerCount()).toBe(1);

			await clock.advance(4999);
			expect(scanCalls).toHaveLength(1);

			await clock.advance(1);
			expect(scanCalls).toHaveLength(2);
			expect(changedPathScans).toEqual([["/media/movies/video.mp4"], ["/media/movies/video.mp4"]]);
			expect(service.getPendingTimerCount()).toBe(0);
		} finally {
			cleanup();
		}
	});

	test("a scan retry keeps paths from events that arrived while the failed enqueue was in flight", async () => {
		const { service, clock, scanCalls, changedPathScans, cleanup } = createHarness();
		try {
			let calls = 0;
			service.registerScanner((libraryId, pathId, changedPaths) => {
				calls++;
				scanCalls.push({ libraryId, pathId });
				changedPathScans.push(changedPaths);
				if (calls === 1) {
					service.handleFsEvent("lib-1", "path-1", "/media/movies", "change", "second.mkv");

					return Promise.reject(new Error("enqueue failed"));
				}

				return Promise.resolve({ success: true, operationId: "op-1", status: "pending" });
			});

			service.handleFsEvent("lib-1", "path-1", "/media/movies", "change", "first.mkv");
			await clock.advance(2000);
			expect(scanCalls).toHaveLength(1);

			await clock.advance(5000);
			expect(scanCalls).toHaveLength(2);
			expect(changedPathScans[1]?.toSorted()).toEqual(["/media/movies/first.mkv", "/media/movies/second.mkv"]);
		} finally {
			cleanup();
		}
	});

	test("drops a scan after repeated enqueue failures until the periodic rescan", async () => {
		const { service, clock, scanCalls, changedPathScans, cleanup } = createHarness();
		try {
			service.registerScanner((libraryId, pathId, changedPaths) => {
				scanCalls.push({ libraryId, pathId });
				changedPathScans.push(changedPaths);

				return Promise.reject(new Error("enqueue failed"));
			});

			service.handleFsEvent("lib-1", "path-1", "/media/movies", "change", "video.mp4");
			await clock.advance(2000);
			await clock.advance(5000);
			await clock.advance(10_000);

			expect(scanCalls).toHaveLength(3);
			expect(service.getPendingTimerCount()).toBe(0);

			await clock.advance(120_000);
			expect(scanCalls).toHaveLength(3);
			expect(changedPathScans).toEqual([["/media/movies/video.mp4"], ["/media/movies/video.mp4"], ["/media/movies/video.mp4"]]);
		} finally {
			cleanup();
		}
	});
});

describe("LibraryWatcherService event path filtering", () => {
	test.each([
		{ name: "a file under a nested hidden directory event", filename: "nested/.hidden/movie.mkv" },
		{ name: "a leading dot-segment event", filename: "./movie.mkv" },
		{ name: "a nested dot-segment event", filename: "nested/./movie.mkv" },
		{ name: "a nested parent-traversal event", filename: "nested/../movie.mkv" },
		{ name: "a parent-only event", filename: ".." },
	])("schedules no scan for $name", async ({ filename }) => {
		const { service, clock, scanCalls, changedPathScans, cleanup } = createHarness();
		try {
			service.handleFsEvent("lib-1", "path-1", "/media/movies", "change", filename);

			expect(service.getPendingTimerCount()).toBe(0);

			await clock.advance(2000);

			expect(scanCalls).toEqual([]);
			expect(changedPathScans).toEqual([]);
		} finally {
			cleanup();
		}
	});

	test.each([
		{ name: "a nested file event", rootPath: "/media/movies", filename: "season/second.mkv", expected: "/media/movies/season/second.mkv" },
		{ name: "a directory event", rootPath: "/media/movies", filename: "season", expected: "/media/movies/season" },
		{
			name: "a directory event with a trailing separator",
			rootPath: "/media/movies",
			filename: "season/",
			expected: "/media/movies/season",
		},
		{
			name: "a repeated-separator event",
			rootPath: "/media/movies",
			filename: "season//second.mkv",
			expected: "/media/movies/season/second.mkv",
		},
		{ name: "a leading-separator event", rootPath: "/media/movies", filename: "/second.mkv", expected: "/media/movies/second.mkv" },
		{ name: "a two-dot name event", rootPath: "/media/movies", filename: "..foo/second.mkv", expected: "/media/movies/..foo/second.mkv" },
		{
			name: "an event under a root with a trailing separator",
			rootPath: "/media/movies/",
			filename: "trailing-root.mkv",
			expected: "/media/movies/trailing-root.mkv",
		},
		{ name: "an event under the filesystem root", rootPath: "/", filename: "root-file.mkv", expected: "/root-file.mkv" },
	])("reports the canonical changed path for $name", async ({ rootPath, filename, expected }) => {
		const { service, clock, changedPathScans, cleanup } = createHarness();
		try {
			service.handleFsEvent("lib-1", "path-1", rootPath, "change", filename);

			await clock.advance(2000);

			expect(changedPathScans).toEqual([[expected]]);
		} finally {
			cleanup();
		}
	});

	test("reports the watched root itself for an empty filename event", async () => {
		const { service, clock, changedPathScans, cleanup } = createHarness();
		try {
			service.handleFsEvent("lib-1", "path-1", "/media/movies", "change", "");

			await clock.advance(2000);

			expect(changedPathScans).toEqual([["/media/movies"]]);
		} finally {
			cleanup();
		}
	});
});

describe("LibraryWatcherService own-write suppression", () => {
	test("ignores an event for a file this process just wrote", async () => {
		const { service, clock, scanCalls, changedPathScans, cleanup } = createHarness();
		try {
			suppressWatcherPath("/media/movies/own-write.nfo");
			service.handleFsEvent("lib-1", "path-1", "/media/movies", "change", "own-write.nfo");

			expect(service.getPendingTimerCount()).toBe(0);

			await clock.advance(2000);

			expect(scanCalls).toEqual([]);
			expect(changedPathScans).toEqual([]);
		} finally {
			cleanup();
		}
	});

	test("ignores a repeated-separator event for a file this process just wrote", async () => {
		const { service, clock, scanCalls, changedPathScans, cleanup } = createHarness();
		try {
			suppressWatcherPath("/media/movies/nested/own-write-repeated.mkv");
			service.handleFsEvent("lib-1", "path-1", "/media/movies", "change", "nested//own-write-repeated.mkv");

			expect(service.getPendingTimerCount()).toBe(0);

			await clock.advance(2000);

			expect(scanCalls).toEqual([]);
			expect(changedPathScans).toEqual([]);
		} finally {
			cleanup();
		}
	});

	test("ignores an event for a file written under a dot-segment spelling", async () => {
		const { service, clock, scanCalls, changedPathScans, cleanup } = createHarness();
		try {
			suppressWatcherPath("/media/movies/./own-write-dot.nfo");
			service.handleFsEvent("lib-1", "path-1", "/media/movies", "change", "own-write-dot.nfo");

			expect(service.getPendingTimerCount()).toBe(0);

			await clock.advance(2000);

			expect(scanCalls).toEqual([]);
			expect(changedPathScans).toEqual([]);
		} finally {
			cleanup();
		}
	});
});
