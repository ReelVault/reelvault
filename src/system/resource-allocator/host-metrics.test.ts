import { beforeEach, describe, expect, test } from "bun:test";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import {
	CGROUP_V2_CPU_STAT_PATH,
	cgroupCpuPercent,
	getDiskInfo,
	getMemoryInfo,
	memoryReading,
	readCgroupCpuUsageMicros,
	resetCgroupCpuState,
	resolveAvailableMemoryKiB,
} from "./host-metrics.reader";

describe("memoryReading", () => {
	test("keeps used memory between zero and the total, and reports zero percent for a zero total", () => {
		expect(memoryReading(2048, -100)).toEqual({ usedMb: 0, totalMb: 2048, percent: 0 });
		expect(memoryReading(2048, 4096)).toEqual({ usedMb: 2048, totalMb: 2048, percent: 100 });
		expect(memoryReading(0, 10)).toEqual({ usedMb: 0, totalMb: 0, percent: 0 });
	});
});

describe("resolveAvailableMemoryKiB", () => {
	test("counts the reclaimable ZFS ARC as available", () => {
		const total = 8 * 1024 * 1024;
		// 1 GB MemAvailable + 4 GB reclaimable ARC on an 8 GB host.
		expect(resolveAvailableMemoryKiB(total, 1 * 1024 * 1024, 4 * 1024 * 1024)).toBe(5 * 1024 * 1024);
	});

	test("caps available memory at the installed total", () => {
		expect(resolveAvailableMemoryKiB(8 * 1024 * 1024, 6 * 1024 * 1024, 20 * 1024 * 1024)).toBe(8 * 1024 * 1024);
	});

	test("leaves a host without a ZFS ARC unchanged", () => {
		expect(resolveAvailableMemoryKiB(8 * 1024 * 1024, 6 * 1024 * 1024, 0)).toBe(6 * 1024 * 1024);
	});
});

describe("getMemoryInfo", () => {
	// KiB fixtures: 8192 MiB host, 4096 MiB available, 2048 MiB cgroup limit,
	// 512 MiB cgroup usage, 1024 MiB reclaimable ARC.
	let limitKiB: number | undefined;
	let usageKiB: number | undefined;
	let totalKiB: number | undefined;
	let availableKiB: number | undefined;
	let arcKiB: number | undefined;
	let usageReads = 0;
	let arcReads = 0;

	function stubMemoryReaders(): void {
		mockModuleWithRealExports("@/utils/memory/mem.utils", {
			readCgroupMemoryLimitKiB: () => limitKiB,
			readCgroupMemoryUsageKiB: () => {
				usageReads++;

				return usageKiB;
			},
			getTotalMemoryKiB: () => totalKiB,
			getAvailableMemoryKiB: () => availableKiB,
			getZfsArcReclaimableKiB: () => {
				arcReads++;

				return arcKiB;
			},
		});
	}

	beforeEach(() => {
		limitKiB = undefined;
		usageKiB = undefined;
		totalKiB = 8_388_608;
		availableKiB = 4_194_304;
		arcKiB = undefined;
		usageReads = 0;
		arcReads = 0;
	});

	test("reports cgroup usage against the limit when a limit is set", () => {
		limitKiB = 2_097_152;
		usageKiB = 524_288;
		stubMemoryReaders();
		try {
			expect(getMemoryInfo()).toEqual({ usedMb: 512, totalMb: 2048, percent: 25 });
			expect(usageReads).toBe(1);
			expect(arcReads).toBe(0);
		} finally {
			restoreModuleMocks();
		}
	});

	test("reports zero usage against the limit when the usage counter is missing", () => {
		limitKiB = 2_097_152;
		stubMemoryReaders();
		try {
			expect(getMemoryInfo()).toEqual({ usedMb: 0, totalMb: 2048, percent: 0 });
		} finally {
			restoreModuleMocks();
		}
	});

	test("reports host memory without reading cgroup usage when no limit is set and no ZFS ARC file exists", () => {
		usageKiB = 999_999;
		stubMemoryReaders();
		try {
			expect(getMemoryInfo()).toEqual({ usedMb: 4096, totalMb: 8192, percent: 50 });
			expect(usageReads).toBe(0);
			expect(arcReads).toBe(1);
		} finally {
			restoreModuleMocks();
		}
	});

	test("counts a present ZFS ARC as available when the cgroup files are missing", () => {
		arcKiB = 1_048_576;
		stubMemoryReaders();
		try {
			expect(getMemoryInfo()).toEqual({ usedMb: 3072, totalMb: 8192, percent: 37.5 });
			expect(usageReads).toBe(0);
		} finally {
			restoreModuleMocks();
		}
	});

	test("falls back to host memory without reading cgroup usage when the limit rounds to zero", () => {
		limitKiB = 100;
		usageKiB = 524_288;
		stubMemoryReaders();
		try {
			expect(getMemoryInfo()).toEqual({ usedMb: 4096, totalMb: 8192, percent: 50 });
			expect(usageReads).toBe(0);
		} finally {
			restoreModuleMocks();
		}
	});

	test("reports the same cgroup reading on repeated snapshots while a limit is set", () => {
		limitKiB = 2_097_152;
		usageKiB = 524_288;
		stubMemoryReaders();
		try {
			expect(getMemoryInfo()).toEqual({ usedMb: 512, totalMb: 2048, percent: 25 });
			expect(getMemoryInfo()).toEqual({ usedMb: 512, totalMb: 2048, percent: 25 });
			// Usage is a live counter, re-read per snapshot under a limit.
			expect(usageReads).toBe(2);
		} finally {
			restoreModuleMocks();
		}
	});
});

describe("cgroup CPU source", () => {
	beforeEach(() => {
		resetCgroupCpuState();
	});

	test("retries container accounting after a transient read failure", async () => {
		let unreadable = true;
		const readText = (path: string) =>
			path === CGROUP_V2_CPU_STAT_PATH && unreadable
				? Promise.reject(new Error("transient I/O error"))
				: Promise.resolve("usage_usec 1000000\n");

		expect(await readCgroupCpuUsageMicros(readText, 0)).toBeUndefined();
		// Still inside the retry window: no re-probe, still unavailable.
		expect(await readCgroupCpuUsageMicros(readText, 30_000)).toBeUndefined();
		unreadable = false;
		expect(await readCgroupCpuUsageMicros(readText, 61_000)).toBe(1_000_000);
	});

	test("keeps a working v2 source across a single unreadable sample", async () => {
		let unreadable = false;
		const readText = (path: string) =>
			path === CGROUP_V2_CPU_STAT_PATH && unreadable
				? Promise.reject(new Error("transient I/O error"))
				: Promise.resolve("usage_usec 2000000\n");

		expect(await readCgroupCpuUsageMicros(readText, 0)).toBe(2_000_000);
		unreadable = true;
		expect(await readCgroupCpuUsageMicros(readText, 1_000)).toBeUndefined();
		unreadable = false;
		expect(await readCgroupCpuUsageMicros(readText, 2_000)).toBe(2_000_000);
	});
});

describe("getDiskInfo", () => {
	test("reports the usage computed from the volume figures", async () => {
		// 10 blocks of 1 GiB with 4 available: 10 GiB total, 6 GiB used.
		const reading = await getDiskInfo("/media", () => Promise.resolve({ blocks: 10, bsize: 1_073_741_824, bavail: 4 }));

		expect(reading).toEqual({ usedGb: 6, totalGb: 10, percent: 60 });
	});

	test("a volume reading that never settles reports no data within the deadline instead of wedging collection", async () => {
		const reading = await getDiskInfo(
			"/media",
			() =>
				new Promise<never>(() => {
					// Never settles: the deadline must cut the reading off.
				}),
			20,
		);

		expect(reading).toEqual({ usedGb: 0, totalGb: 0, percent: 0 });
	});

	test("a volume reading that fails reports no data instead of throwing into the snapshot", async () => {
		const reading = await getDiskInfo("/media", () => Promise.reject(new Error("mount gone")));

		expect(reading).toEqual({ usedGb: 0, totalGb: 0, percent: 0 });
	});
});

describe("cgroupCpuPercent", () => {
	beforeEach(() => {
		resetCgroupCpuState();
	});

	test("reports container CPU from the second reading, scaled by the cores the container may use", () => {
		// The first reading only sets the baseline.
		cgroupCpuPercent(1_000_000, 10_000, 2);

		// One core-second of CPU in one second, on a container allowed two cores: 50%.
		expect(cgroupCpuPercent(2_000_000, 11_000, 2)).toBe(50);
	});
});
