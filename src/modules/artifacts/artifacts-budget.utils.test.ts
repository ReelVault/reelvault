import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { systemSettingsStore } from "@/config/system-settings.store";
import { getFileStats } from "@/utils/filesystem/file.utils";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { checkProperty, custom } from "../../../tests/helpers/property.helper";
import {
	artifactVolumeRoot,
	assertCoreArtifactsBudget,
	computeAutoBudgetBytes,
	isStorageBudgetError,
	readArtifactsVolumeForPath,
	resolveCoreArtifactsBudgetBytes,
} from "./artifacts-budget.utils";

const GIBIBYTE = 1024 * 1024 * 1024;

// The volume is injected, so no case depends on the free space of the machine running it.
const roomyVolume = () => Promise.resolve({ totalBytes: 100 * GIBIBYTE, freeBytes: 50 * GIBIBYTE });

afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
});

describe("computeAutoBudgetBytes", () => {
	test("clamps 5% of the volume capacity to 5–100 GiB", () => {
		expect(computeAutoBudgetBytes(40 * GIBIBYTE)).toBe(5 * GIBIBYTE);
		expect(computeAutoBudgetBytes(200 * GIBIBYTE)).toBe(10 * GIBIBYTE);
		expect(computeAutoBudgetBytes(4096 * GIBIBYTE)).toBe(100 * GIBIBYTE);
	});

	test("follows the documented 5% clamp and never shrinks as the volume grows", () => {
		const MIN_BUDGET = 5 * GIBIBYTE;
		const MAX_BUDGET = 100 * GIBIBYTE;
		const documented = (totalBytes: number) => Math.min(Math.max(Math.round(totalBytes * 0.05), MIN_BUDGET), MAX_BUDGET);
		const volume = custom((random) => Math.floor(random() * 20_000) * GIBIBYTE);

		checkProperty(
			volume,
			(totalBytes) => {
				expect(computeAutoBudgetBytes(totalBytes)).toBe(documented(totalBytes));
			},
			{ runs: 300, seed: 0x42554447 },
		);

		checkProperty(
			custom((random) => {
				const lower = Math.floor(random() * 20_000) * GIBIBYTE;
				return { lower, higher: lower + Math.floor(random() * 20_000) * GIBIBYTE };
			}),
			({ lower, higher }) => {
				const lowerBudget = computeAutoBudgetBytes(lower);
				const higherBudget = computeAutoBudgetBytes(higher);
				expect(lowerBudget).toBeLessThanOrEqual(higherBudget);
			},
			{ runs: 300, seed: 0x4d4f4e4f },
		);
	});
});

describe("artifactVolumeRoot", () => {
	test("resolves a sidecar artifact to the directory next to its video", () => {
		expect(artifactVolumeRoot(join("/srv/media/Movies", ".reelvault-trickplay", "artifact-1"))).toBe(
			join("/srv/media/Movies", ".reelvault-trickplay"),
		);
	});
});

describe("resolveCoreArtifactsBudgetBytes", () => {
	test("returns the configured budget in bytes when set", async () => {
		systemSettingsStore.setRuntimeValue("system.artifacts.coreMaxStorageGb", 7);

		expect(await resolveCoreArtifactsBudgetBytes()).toBe(7 * GIBIBYTE);
	});

	test("resolves the auto budget of a new directory from its nearest existing ancestor", async () => {
		systemSettingsStore.setRuntimeValue("system.artifacts.coreMaxStorageGb", 0);
		const root = await mkdtemp(join(tmpdir(), "reelvault-artifacts-budget-"));
		try {
			const stats = await statfs(root);
			const expectedBudget = Math.min(Math.max(Math.round(stats.blocks * stats.bsize * 0.05), 5 * GIBIBYTE), 100 * GIBIBYTE);

			const existing = await resolveCoreArtifactsBudgetBytes(join(root, "artifact"));
			const missing = await resolveCoreArtifactsBudgetBytes(join(root, "new", "nested", "artifact"));

			expect(existing).toBe(expectedBudget);
			expect(missing).toBe(expectedBudget);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("falls back to the auto ceiling when the volume reading never settles", async () => {
		systemSettingsStore.setRuntimeValue("system.artifacts.coreMaxStorageGb", 0);
		const root = await mkdtemp(join(tmpdir(), "reelvault-artifacts-budget-hang-"));
		try {
			const budget = await resolveCoreArtifactsBudgetBytes(
				join(root, "artifact"),
				() =>
					new Promise<never>(() => {
						// Never settles: the deadline must cut the reading off.
					}),
				20,
			);

			expect(budget).toBe(100 * GIBIBYTE);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("readArtifactsVolumeForPath", () => {
	test("reads the volume of the nearest existing ancestor of a missing directory", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-artifacts-volume-"));
		try {
			const stats = await statfs(root);

			const volume = await readArtifactsVolumeForPath(join(root, "new", "nested", "artifact"));

			expect(volume.totalBytes).toBe(stats.blocks * stats.bsize);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("assertCoreArtifactsBudget", () => {
	test("rejects writes above the configured budget", async () => {
		systemSettingsStore.setRuntimeValue("system.artifacts.coreMaxStorageGb", 1);

		await expect(assertCoreArtifactsBudget(2 * GIBIBYTE, 1, roomyVolume)).rejects.toMatchObject({
			code: "artifact.storage_budget_exceeded",
		});
	});

	test("classifies the budget error for skip handling", async () => {
		systemSettingsStore.setRuntimeValue("system.artifacts.coreMaxStorageGb", 1);

		const failure = await assertCoreArtifactsBudget(2 * GIBIBYTE, 1, roomyVolume).catch((error: unknown) => error);

		expect(isStorageBudgetError(failure)).toBe(true);
		expect(isStorageBudgetError(new Error("nope"))).toBe(false);
	});

	test("accepts writes within the configured budget", async () => {
		systemSettingsStore.setRuntimeValue("system.artifacts.coreMaxStorageGb", 10);

		await expect(assertCoreArtifactsBudget(1, 1, roomyVolume)).resolves.toBeUndefined();
	});

	test("refuses a write that would leave the artifacts volume under one gibibyte free", async () => {
		systemSettingsStore.setRuntimeValue("system.artifacts.coreMaxStorageGb", 10);
		const nearlyFull = () => Promise.resolve({ totalBytes: 100 * GIBIBYTE, freeBytes: 2 * GIBIBYTE });

		await expect(assertCoreArtifactsBudget(1, 2 * GIBIBYTE, nearlyFull)).rejects.toMatchObject({
			code: "artifact.storage_budget_exceeded",
		});
	});

	test("accepts a write that leaves exactly one gibibyte free", async () => {
		systemSettingsStore.setRuntimeValue("system.artifacts.coreMaxStorageGb", 10);
		const exactlyEnough = () => Promise.resolve({ totalBytes: 100 * GIBIBYTE, freeBytes: 3 * GIBIBYTE });

		await expect(assertCoreArtifactsBudget(1, 2 * GIBIBYTE, exactlyEnough)).resolves.toBeUndefined();
	});

	test("treats the previous generation's bytes as reclaimed by a replacement", async () => {
		systemSettingsStore.setRuntimeValue("system.artifacts.coreMaxStorageGb", 1);

		// 1.5 GiB on disk, but 1 GiB belongs to the artifacts this write replaces.
		await expect(assertCoreArtifactsBudget(1.5 * GIBIBYTE, 1, roomyVolume, GIBIBYTE)).resolves.toBeUndefined();
	});
});

describe("existing ancestor memo", () => {
	afterAll(() => {
		restoreModuleMocks();
	});

	test("resolves the volume root of a repeated artifact path without a second stat", async () => {
		systemSettingsStore.setRuntimeValue("system.artifacts.coreMaxStorageGb", 0);
		const root = await mkdtemp(join(tmpdir(), "reelvault-artifacts-memo-"));
		const realGetFileStats = getFileStats;
		let statCalls = 0;
		mockModuleWithRealExports("@/utils/filesystem/file.utils", {
			getFileStats: async (path: string) => {
				statCalls++;
				return await realGetFileStats(path);
			},
		});
		try {
			const storagePath = join(root, "new", "nested", "artifact");
			await assertCoreArtifactsBudget(1, 1, roomyVolume, 0, storagePath);
			statCalls = 0;

			await assertCoreArtifactsBudget(1, 1, roomyVolume, 0, storagePath);

			expect(statCalls).toBe(0);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("keeps refusing an over-budget write on a repeated path", async () => {
		systemSettingsStore.setRuntimeValue("system.artifacts.coreMaxStorageGb", 1);
		const root = await mkdtemp(join(tmpdir(), "reelvault-artifacts-memo-refusal-"));
		try {
			const storagePath = join(root, "artifact");
			for (let attempt = 0; attempt < 2; attempt++) {
				await expect(assertCoreArtifactsBudget(2 * GIBIBYTE, 1, roomyVolume, 0, storagePath)).rejects.toMatchObject({
					code: "artifact.storage_budget_exceeded",
				});
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});
