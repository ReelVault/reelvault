import { describe, expect, spyOn, test } from "bun:test";

import type { SystemSettingKey } from "@/config/system-settings.definitions";
import { systemSettingsStore } from "@/config/system-settings.store";

import { scaleTimeoutMsForFactor, SystemResourcesService } from "./system-resources.service";

/** Installs runtime overrides, runs the body, always restores the store. */
function withSettings(values: Partial<Record<SystemSettingKey, unknown>>, run: () => void): void {
	try {
		systemSettingsStore.setRuntimeValues(values);
		run();
	} finally {
		systemSettingsStore.clearRuntimeValues();
	}
}

describe("SystemResourcesService sizing formulas (injected hardware)", () => {
	test("derives every budget from effectiveCores × speedFactor", () => {
		// [cores, speedFactor, profile, expected budgets]
		interface ExpectedBudgets {
			capacity: number;
			reserved: number;
			background: number;
			ffmpeg: number;
			sharp: number;
			scanner: number;
			ffprobe: number;
			pool: number;
			trickplay: number;
		}
		const table: ReadonlyArray<[number, number, "balanced" | "conservative" | "performance", ExpectedBudgets]> = [
			// 2 fast cores: floor(2/2)=1 ffmpeg thread; pool floor hits the 3 minimum.
			[2, 1.0, "balanced", { capacity: 2, reserved: 1, background: 1, ffmpeg: 1, sharp: 1, scanner: 1, ffprobe: 1, pool: 3, trickplay: 1 }],
			// 4 fast cores: balanced reserve ceil(4×0.33)=2; ffmpeg gets half the cores.
			[4, 1.0, "balanced", { capacity: 4, reserved: 2, background: 2, ffmpeg: 2, sharp: 2, scanner: 2, ffprobe: 2, pool: 5, trickplay: 1 }],
			// 8 slow cores: balanced auto-downgrades to conservative reserve ceil(8×0.5)=4.
			[8, 0.5, "balanced", { capacity: 4, reserved: 4, background: 4, ffmpeg: 4, sharp: 2, scanner: 2, ffprobe: 2, pool: 5, trickplay: 2 }],
			// 16 very fast cores: subprocess budgets hit their caps, not capacity.
			[
				16,
				1.5,
				"balanced",
				{ capacity: 24, reserved: 6, background: 10, ffmpeg: 8, sharp: 4, scanner: 6, ffprobe: 3, pool: 12, trickplay: 2 },
			],
			// 32 slowest cores: threads cap at 8, pool at 12.
			[
				32,
				0.35,
				"balanced",
				{ capacity: 11, reserved: 16, background: 16, ffmpeg: 8, sharp: 4, scanner: 5, ffprobe: 3, pool: 12, trickplay: 2 },
			],
			// Explicit conservative keeps the 50% reserve even on fast cores.
			[
				8,
				1.0,
				"conservative",
				{ capacity: 8, reserved: 4, background: 4, ffmpeg: 4, sharp: 4, scanner: 4, ffprobe: 3, pool: 10, trickplay: 2 },
			],
			// Performance reserve floor(eff×0.15), minimum 1.
			[
				8,
				1.0,
				"performance",
				{ capacity: 8, reserved: 1, background: 7, ffmpeg: 4, sharp: 4, scanner: 4, ffprobe: 3, pool: 10, trickplay: 2 },
			],
		];

		// The table pins a large host so the RAM cap does not hide the CPU formula.
		const largeHostKiB = 32 * 1024 * 1024;
		for (const [cores, speedFactor, profile, expected] of table) {
			const service = new SystemResourcesService({
				cores: () => cores,
				speedFactor: () => speedFactor,
				totalMemoryKiB: () => largeHostKiB,
			});
			withSettings({ "system.resources.cpuProfile": profile }, () => {
				const metrics = service.getMetrics();

				expect(metrics.detectedCores).toBe(cores);
				expect(metrics.effectiveCores).toBe(cores);
				expect(metrics.speedFactor).toBe(speedFactor);
				expect(metrics.capacity).toBe(expected.capacity);
				expect(metrics.reservedWebCores).toBe(expected.reserved);
				expect(metrics.backgroundBudgetCores).toBe(expected.background);
				expect(metrics.ffmpegThreads).toBe(expected.ffmpeg);
				expect(metrics.sharpConcurrency).toBe(expected.sharp);
				expect(metrics.scannerConcurrency).toBe(expected.scanner);
				expect(metrics.ffprobeConcurrency).toBe(expected.ffprobe);
				expect(metrics.workerPoolMaxConcurrent).toBe(expected.pool);
				expect(service.getTrickplayConcurrency()).toBe(expected.trickplay);
			});
		}
	});

	test("admin numeric overrides always win over the derivation", () => {
		// Regression: readPositiveNumber treated number-typed runtime values as
		// invalid, silently discarding every admin override.
		const service = new SystemResourcesService({ cores: () => 16, speedFactor: () => 1.0 });
		withSettings(
			{
				"system.resources.maxCpuCores": 4,
				"system.resources.ffmpegMaxThreads": 2,
				"system.resources.workerPoolMaxConcurrent": 6,
				"system.resources.cpuProfile": "custom",
				"system.resources.reservedCoresForWeb": 1,
			},
			() => {
				const metrics = service.getMetrics();

				expect(metrics.configuredMaxCores).toBe(4);
				expect(metrics.effectiveCores).toBe(4);
				expect(metrics.ffmpegThreads).toBe(2);
				expect(metrics.workerPoolMaxConcurrent).toBe(6);
				expect(metrics.reservedWebCores).toBe(1);
			},
		);
	});

	test("custom reserve clamps to [1, effectiveCores - 1]", () => {
		const service = new SystemResourcesService({ cores: () => 4, speedFactor: () => 1.0 });
		withSettings({ "system.resources.cpuProfile": "custom", "system.resources.reservedCoresForWeb": 10 }, () => {
			expect(service.getMetrics().reservedWebCores).toBe(3);
		});
		service.clearMetricsCache();
		withSettings({ "system.resources.cpuProfile": "custom", "system.resources.reservedCoresForWeb": 1 }, () => {
			expect(service.getMetrics().reservedWebCores).toBe(1);
		});
	});

	test("performance profile keeps minimum 1 reserve on tiny machines", () => {
		const service = new SystemResourcesService({ cores: () => 2, speedFactor: () => 1.0 });
		withSettings({ "system.resources.cpuProfile": "performance" }, () => {
			expect(service.getMetrics().reservedWebCores).toBe(1);
		});
	});
});

describe("SystemResourcesService per-worker and memory budgets", () => {
	test("very slow cores get effort 2, slow cores 4 and modern cores 5", () => {
		// The speed factor is a host measurement; stub it so each literal tier
		// boundary is exercised regardless of the runner's benchmark score.
		const service = new SystemResourcesService({ cores: () => 4, speedFactor: () => 1 });
		const speedFactor = spyOn(service, "getSpeedFactor");
		try {
			speedFactor.mockReturnValue(0.2);
			expect(service.getImageEffort()).toBe(2);
			speedFactor.mockReturnValue(0.35);
			expect(service.getImageEffort()).toBe(2);
			speedFactor.mockReturnValue(0.5);
			expect(service.getImageEffort()).toBe(4);
			speedFactor.mockReturnValue(1);
			expect(service.getImageEffort()).toBe(5);
		} finally {
			speedFactor.mockRestore();
		}
	});

	test("software transcode cap grows with capacity and stops at four", () => {
		expect(new SystemResourcesService({ cores: () => 1, speedFactor: () => 1 }).getSoftwareTranscodeConcurrency()).toBe(2);
		expect(new SystemResourcesService({ cores: () => 4, speedFactor: () => 1 }).getSoftwareTranscodeConcurrency()).toBe(4);
		expect(new SystemResourcesService({ cores: () => 16, speedFactor: () => 1 }).getSoftwareTranscodeConcurrency()).toBe(4);
	});

	test("caps trickplay grids to one below 16 GB of RAM even when the CPU budget funds two", () => {
		const twelveGb = new SystemResourcesService({
			cores: () => 8,
			speedFactor: () => 0.5,
			totalMemoryKiB: () => 12 * 1024 * 1024,
		});
		const thirtyTwoGb = new SystemResourcesService({
			cores: () => 8,
			speedFactor: () => 0.5,
			totalMemoryKiB: () => 32 * 1024 * 1024,
		});

		expect(twelveGb.getTrickplayConcurrency()).toBe(1);
		expect(thirtyTwoGb.getTrickplayConcurrency()).toBe(2);
	});

	test("two frame decoders fit an 8 GB+ host with enough CPU capacity, one otherwise", () => {
		const slowTwelveGb = new SystemResourcesService({
			cores: () => 12,
			speedFactor: () => 0.35,
			totalMemoryKiB: () => 12 * 1024 * 1024,
		});
		const smallFourGb = new SystemResourcesService({
			cores: () => 2,
			speedFactor: () => 1,
			totalMemoryKiB: () => 4 * 1024 * 1024,
		});

		// 12 cores × 0.35 → capacity 4, and 12 GB of RAM.
		expect(slowTwelveGb.getTrickplayFrameConcurrency()).toBe(2);
		expect(smallFourGb.getTrickplayFrameConcurrency()).toBe(1);
	});

	test("worker auto-concurrency scales with capacity, not thread count", () => {
		// capacity = 4 (4 cores × 1.0).
		const service = new SystemResourcesService({ cores: () => 4, speedFactor: () => 1.0 });
		expect(service.getWorkerAutoConcurrency("image-processing")).toBe(2);
		expect(service.getWorkerAutoConcurrency("imageOptimization")).toBe(2);
		expect(service.getWorkerAutoConcurrency("metadata-refresh")).toBe(2);
		expect(service.getWorkerAutoConcurrency("media-file-technical-refresh")).toBe(1);
		expect(service.getWorkerAutoConcurrency("media-file-analysis")).toBe(1);
		expect(service.getWorkerAutoConcurrency("unknown-worker")).toBe(1);
	});

	test("RAM-scaled budgets clamp to their floor and ceiling", () => {
		// 0.5 GB * 32 = 16 in-flight responses; below 2 GiB the 32 floor scales to 8, so the scaled value stands
		const tinyMemService = new SystemResourcesService({ totalMemoryKiB: () => 512 * 1024 });
		expect(tinyMemService.getMaxInflightResponses()).toBe(16);
		// 0.5 GB * 2 = 1 entry, raised to the scaled floor of 25 * 0.25 = 6
		expect(tinyMemService.getRamScaled(2, 25, 100)).toBe(6);

		// 64 GB * 40 = 2560 entries, lowered to the max of 100
		const hugeMemService = new SystemResourcesService({ totalMemoryKiB: () => 64 * 1024 * 1024 });
		expect(hugeMemService.getRamScaled(40, 25, 100)).toBe(100);
	});

	test("totalMemoryKiB override drives RAM-scaled cache and inflight budgets", () => {
		// 4 GB RAM = 4 * 1024 * 1024 KiB
		const lowMemService = new SystemResourcesService({ totalMemoryKiB: () => 4 * 1024 * 1024 });
		expect(lowMemService.getTotalMemoryKiB()).toBe(4 * 1024 * 1024);
		// 4 GB * 32 = 128 max in flight responses
		expect(lowMemService.getMaxInflightResponses()).toBe(128);
		// 4 GB * 10 = 40 entries
		expect(lowMemService.getRamScaled(10, 20, 200)).toBe(40);

		// 32 GB RAM = 32 * 1024 * 1024 KiB
		const highMemService = new SystemResourcesService({ totalMemoryKiB: () => 32 * 1024 * 1024 });
		// 32 GB * 32 = 1024 -> clamped to 256
		expect(highMemService.getMaxInflightResponses()).toBe(256);
	});

	test("RAM-scaled byte budget multiplies per GiB and clamps to the bounds", () => {
		const mib = 1024 * 1024;
		const lowMemService = new SystemResourcesService({ totalMemoryKiB: () => 4 * 1024 * 1024 });
		// 4 GB * 8 MiB = 32 MiB, exactly the floor
		expect(lowMemService.getRamScaled(8 * mib, 32 * mib, 256 * mib)).toBe(32 * mib);
		// 4 GB * 2 MiB = 8 MiB -> clamped up to the 32 MiB floor
		expect(lowMemService.getRamScaled(2 * mib, 32 * mib, 256 * mib)).toBe(32 * mib);

		const highMemService = new SystemResourcesService({ totalMemoryKiB: () => 30 * 1024 * 1024 });
		// 30 GB * 2 MiB = 60 MiB, inside the bounds
		expect(highMemService.getRamScaled(2 * mib, 32 * mib, 256 * mib)).toBe(60 * mib);
		// 30 GB * 16 MiB = 480 MiB -> clamped down to the 256 MiB ceiling
		expect(highMemService.getRamScaled(16 * mib, 32 * mib, 256 * mib)).toBe(256 * mib);
	});
});

describe("SystemResourcesService sharp concurrency RAM ceiling", () => {
	test("ram ceiling ramps sharp concurrency with installed memory up to the CPU budget", () => {
		const gibKiB = 1024 * 1024;
		// 16 fast cores: capacity 24, CPU sharp budget 4 — only the RAM ceiling binds below 8 GiB.
		const sixteenFastAt = (ramGiB: number) =>
			new SystemResourcesService({ cores: () => 16, speedFactor: () => 1.5, totalMemoryKiB: () => ramGiB * gibKiB });
		expect(sixteenFastAt(1).getSharpConcurrency()).toBe(1);
		expect(sixteenFastAt(2).getSharpConcurrency()).toBe(1);
		expect(sixteenFastAt(4).getSharpConcurrency()).toBe(2);
		expect(sixteenFastAt(8).getSharpConcurrency()).toBe(4);
		expect(sixteenFastAt(32).getSharpConcurrency()).toBe(4);

		// 4 fast cores: capacity 4, CPU sharp budget 2 — the RAM ceiling binds only below 4 GiB.
		const fourCoreAt = (ramGiB: number) =>
			new SystemResourcesService({ cores: () => 4, speedFactor: () => 1, totalMemoryKiB: () => ramGiB * gibKiB });
		expect(fourCoreAt(2).getSharpConcurrency()).toBe(1);
		expect(fourCoreAt(4).getSharpConcurrency()).toBe(2);
		expect(fourCoreAt(32).getSharpConcurrency()).toBe(2);

		// Unknown RAM takes the minimum, like every other RAM-scaled budget.
		const unknownRam = new SystemResourcesService({ cores: () => 16, speedFactor: () => 1.5, totalMemoryKiB: () => undefined });
		expect(unknownRam.getSharpConcurrency()).toBe(1);
	});
});

describe("SystemResourcesService sub-2 GiB RAM tier", () => {
	test("below 2 GiB the floor scales with installed RAM and at 2 GiB and above it is unchanged", () => {
		const mib = 1024 * 1024;
		const atGiB = (gib: number) => new SystemResourcesService({ totalMemoryKiB: () => gib * mib });

		// Floor-bound budget (2 MiB per GiB, 32 MiB floor): the scaled value sits under the floor through 16 GiB.
		expect(atGiB(0.5).getRamScaled(2 * mib, 32 * mib, 256 * mib)).toBe(8 * mib);
		expect(atGiB(1).getRamScaled(2 * mib, 32 * mib, 256 * mib)).toBe(16 * mib);
		expect(atGiB(1.5).getRamScaled(2 * mib, 32 * mib, 256 * mib)).toBe(24 * mib);
		expect(atGiB(2).getRamScaled(2 * mib, 32 * mib, 256 * mib)).toBe(32 * mib);
		expect(atGiB(4).getRamScaled(2 * mib, 32 * mib, 256 * mib)).toBe(32 * mib);

		// Scaled-binds budget (32 in-flight per GiB, floor 32): the scaled value stands at 1 GiB and the halved floor at 0.5 GiB.
		expect(atGiB(1).getMaxInflightResponses()).toBe(32);
		expect(atGiB(0.5).getMaxInflightResponses()).toBe(16);
	});

	test("unknown RAM gives trickplay the minimum grid and frame budgets", () => {
		// 16 fast cores would fund two grids and two decoders; unknown RAM must not assume them.
		const service = new SystemResourcesService({ cores: () => 16, speedFactor: () => 1.5, totalMemoryKiB: () => undefined });

		expect(service.getTrickplayConcurrency()).toBe(1);
		expect(service.getTrickplayFrameConcurrency()).toBe(1);
	});
});

describe("SystemResourcesService XML parse pool size", () => {
	test("the XML parse pool grows to two workers only when capacity funds a second", () => {
		expect(new SystemResourcesService({ cores: () => 1, speedFactor: () => 1 }).getXmlParsePoolSize()).toBe(1);
		// 4 cores × 1.0 → capacity 4: still one worker beside ingest and ffmpeg.
		expect(new SystemResourcesService({ cores: () => 4, speedFactor: () => 1 }).getXmlParsePoolSize()).toBe(1);
		expect(new SystemResourcesService({ cores: () => 16, speedFactor: () => 1 }).getXmlParsePoolSize()).toBe(2);
		// 12 slow cores × 0.35 → capacity 4: slow cores keep one worker.
		expect(new SystemResourcesService({ cores: () => 12, speedFactor: () => 0.35 }).getXmlParsePoolSize()).toBe(1);
	});
});

describe("scaleTimeoutMsForFactor", () => {
	test("fast cores keep the base timeout", () => {
		expect(scaleTimeoutMsForFactor(10_000, 1.0)).toBe(10_000);
		// Above 1.0 clamps to the base — fast machines must not shrink budgets.
		expect(scaleTimeoutMsForFactor(10_000, 1.5)).toBe(10_000);
	});

	test("slow cores get up to 2× headroom", () => {
		expect(scaleTimeoutMsForFactor(10_000, 0.5)).toBe(15_000);
		expect(scaleTimeoutMsForFactor(10_000, 0.35)).toBe(16_500);
		expect(scaleTimeoutMsForFactor(10_000, 0.0)).toBe(20_000);
	});
});
