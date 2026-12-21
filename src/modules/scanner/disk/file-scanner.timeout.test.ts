import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";

import { systemResourcesService } from "@/config/system-resources.service";
import { PromiseTimeoutError } from "@/utils/async/promise.utils";

import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { FileScannerService } from "./file.scanner";

// The scanner resolves path policies from the database; give it a migrated DB.
useTestDatabase();

const DEAD_ROOT = "/media/library";

interface ScanGate {
	promise: Promise<void>;
	release: () => void;
}

function createGate(): ScanGate {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});

	return { promise, release };
}

// Live glob calls inside the mock scan: the concurrency cap is exactly this count.
let liveGlobs = 0;
let maxLiveGlobs = 0;
let startedPaths: string[] = [];
let gates = new Map<string, ScanGate>();
let neverSettling = new Set<string>();
let scannerConcurrency = 2;

mockModuleWithRealExports("@/utils/filesystem/directory.utils", {
	scanFilesWithStatsDetailed: async (path: string) => {
		startedPaths.push(path);
		liveGlobs++;
		maxLiveGlobs = Math.max(maxLiveGlobs, liveGlobs);
		try {
			if (neverSettling.has(path)) {
				await new Promise<never>(() => {
					// Never settles: the per-path timeout is the only thing that can end the scan.
				});
			}
			const gate = gates.get(path);
			if (gate) await gate.promise;

			return {
				entries: [{ filePath: `${path}/movie.mkv`, size: 3, mtimeMs: 1_700_000_000_000 }],
				incomplete: false,
				walkFailed: false,
			};
		} finally {
			liveGlobs--;
		}
	},
});

// When armed, the next loop yield throws a timeout error, standing in for a
// `consume` pass that fails with `PromiseTimeoutError` after its glob settled.
// No current consumer can throw one; the seam pins the gate against it anyway.
let consumeTimeoutArmed = false;

mockModuleWithRealExports("@/utils/async/event-loop.utils", {
	createLoopYielder: () => () => {
		if (consumeTimeoutArmed) {
			consumeTimeoutArmed = false;
			throw new PromiseTimeoutError("consume exceeded its slice (test seam)");
		}
		return undefined;
	},
});

const stubs: MethodStub[] = [];

beforeEach(() => {
	liveGlobs = 0;
	maxLiveGlobs = 0;
	startedPaths = [];
	gates = new Map();
	neverSettling = new Set([DEAD_ROOT]);
	scannerConcurrency = 2;
	consumeTimeoutArmed = false;
	stubs.push(stubMethod(systemResourcesService, "getScannerConcurrency", () => scannerConcurrency));
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

afterAll(() => {
	restoreModuleMocks();
});

describe("FileScannerService path timeout", () => {
	test("skips a path whose scan exceeds the deadline instead of hanging", async () => {
		const scanner = new FileScannerService(20);

		const entries = await scanner.scanWithStats({ paths: ["/media/library"], extensions: [".mkv"] });

		expect(entries).toEqual([]);
	});

	test("admits another root's files when one root times out", async () => {
		const scanner = new FileScannerService(20);

		const entries = await scanner.scanWithStats({ paths: [DEAD_ROOT, "/media/good"], extensions: [".mkv"] });

		expect(entries).toEqual([{ filePath: "/media/good/movie.mkv", size: 3, mtimeMs: 1_700_000_000_000 }]);
	});

	test("reports a timed-out root as incomplete instead of empty", async () => {
		const scanner = new FileScannerService(20);

		const result = await scanner.scanWithStatsDetailed({ paths: [DEAD_ROOT, "/media/good"], extensions: [".mkv"] });

		expect(result.incompleteRoots).toEqual([DEAD_ROOT]);
		expect([...result.entries.values()]).toEqual([{ filePath: "/media/good/movie.mkv", size: 3, mtimeMs: 1_700_000_000_000 }]);
	});
});

describe("FileScannerService abandoned scans", () => {
	test("does not start another glob above the concurrency cap while timed-out scans are abandoned", async () => {
		const deadA = "/media/dead-a";
		const deadB = "/media/dead-b";
		const good = "/media/good";
		const gateA = createGate();
		const gateB = createGate();
		gates.set(deadA, gateA);
		gates.set(deadB, gateB);
		const scanner = new FileScannerService(30);
		const scanPromise = scanner.scanWithStatsDetailed({ paths: [deadA, deadB, good], extensions: [".mkv"] });

		try {
			// Both gated roots pass their 30 ms deadline and are abandoned; the
			// third root must not start its glob on top of the two zombies.
			await Bun.sleep(120);
			expect(startedPaths).toEqual([deadA, deadB]);

			gateA.release();
			await waitFor(() => startedPaths.includes(good));
		} finally {
			gateA.release();
			gateB.release();
		}

		const result = await scanPromise;

		expect(maxLiveGlobs).toBe(2);
		expect([...result.incompleteRoots].toSorted()).toEqual([deadA, deadB]);
		expect([...result.entries.values()]).toEqual([{ filePath: "/media/good/movie.mkv", size: 3, mtimeMs: 1_700_000_000_000 }]);
	});

	test("ends the wait for a free slot when the caller aborts and starts no further glob", async () => {
		scannerConcurrency = 1;
		const dead = "/media/dead-never";
		const good = "/media/good-later";
		neverSettling.add(dead);
		const controller = new AbortController();
		const scanner = new FileScannerService(30);
		const scanPromise = scanner.scanWithStatsDetailed({ paths: [dead, good], extensions: [".mkv"], signal: controller.signal });

		await Bun.sleep(120);
		expect(startedPaths).toEqual([dead]);

		controller.abort();

		await expect(scanPromise).rejects.toBe(controller.signal.reason);
		expect(startedPaths).toEqual([dead]);
	});

	test("keeps the concurrency cap when consume fails with a timeout after its glob settled", async () => {
		const consumeRoot = "/media/consume-timeout";
		const deadB = "/media/dead-b";
		const gatedC = "/media/gated-c";
		const goodD = "/media/good-later-scan";
		const gateB = createGate();
		const gateC = createGate();
		gates.set(deadB, gateB);
		gates.set(gatedC, gateC);
		consumeTimeoutArmed = true;
		const scanner = new FileScannerService(30);
		const scanPromise = scanner.scanWithStatsDetailed({ paths: [consumeRoot, deadB, gatedC, goodD], extensions: [".mkv"] });

		try {
			// consumeRoot's glob settles at once and its consume pass then throws
			// the timeout. If that released the glob's slot a second time, the
			// gate would admit goodD alongside the two still-running globs.
			await Bun.sleep(120);
			expect([...startedPaths].toSorted()).toEqual([consumeRoot, deadB, gatedC].toSorted());
			expect(maxLiveGlobs).toBe(2);
		} finally {
			gateB.release();
			gateC.release();
		}

		const result = await scanPromise;

		expect([...result.incompleteRoots].toSorted()).toEqual([consumeRoot, deadB, gatedC].toSorted());
		expect([...result.entries.values()].map((entry) => entry.filePath).toSorted()).toEqual([
			`${consumeRoot}/movie.mkv`,
			`${goodD}/movie.mkv`,
		]);
		expect(maxLiveGlobs).toBe(2);
	});
});
