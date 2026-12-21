import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { systemResourcesService } from "@/config/system-resources.service";
import { systemSettingsStore } from "@/config/system-settings.store";
import { canonicalWorkerId, UNCATEGORIZED_WORKER_IDS } from "@/config/worker-ids.utils";
import { serverRescueService } from "@/system/server-rescue.service";

import { stubMethod } from "../../tests/helpers/method-stub.helper";
import { loadBuiltInWorkers } from "./built-in.loader";

const activeStubs: Array<{ restore(): void }> = [];

describe("built-in workers", () => {
	test("gives every built-in worker a unique id", async () => {
		const builtInWorkers = await loadBuiltInWorkers();
		const ids = builtInWorkers.map((w) => w.id);

		expect(new Set(ids).size).toBe(ids.length);
	});

	test("registers the Discover refresh worker with a scheduled startup trigger", async () => {
		activeStubs.push(stubMethod(systemResourcesService, "getIoConcurrency", () => 1));
		const builtInWorkers = await loadBuiltInWorkers();
		const worker = builtInWorkers.find((definition) => definition.id === "discover-recommendations-refresh");
		if (!worker) throw new Error("Discover refresh worker is not registered");

		expect(worker.concurrency).toBe(1);
		expect(worker.defaultTriggers).toMatchObject([
			{ id: "discover-refresh-startup", type: "startup" },
			{ id: "discover-refresh-interval", type: "interval", intervalMinutes: 720 },
		]);
	});

	test("every registered worker id is categorized or explicitly uncategorized", async () => {
		const builtInWorkers = await loadBuiltInWorkers();
		const registeredIds = builtInWorkers.map((worker) => worker.id);

		for (const id of registeredIds) {
			const categorized = canonicalWorkerId(id) !== undefined;
			const explicitlyUncategorized = UNCATEGORIZED_WORKER_IDS.has(id);

			expect({ id, covered: categorized || explicitlyUncategorized }).toEqual({ id, covered: true });
		}
	});

	test("the uncategorized set contains no orphaned ids", async () => {
		const builtInWorkers = await loadBuiltInWorkers();
		const registeredIds = new Set(builtInWorkers.map((worker) => worker.id));

		for (const id of UNCATEGORIZED_WORKER_IDS) {
			expect(registeredIds.has(id)).toBe(true);
		}
	});

	test("updates worker concurrency dynamically when system settings change", async () => {
		const builtInWorkers = await loadBuiltInWorkers();
		const imageWorker = builtInWorkers.find((w) => w.id === "image-processing");
		if (!imageWorker) throw new Error("Required worker definition not found");

		systemSettingsStore.setRuntimeValue("workers.definitions.imageProcessing.concurrency", 8);
		expect(imageWorker.concurrency).toBe(8);

		systemSettingsStore.setRuntimeValue("workers.definitions.imageProcessing.concurrency", 2);
		expect(imageWorker.concurrency).toBe(2);

		systemSettingsStore.clearRuntimeValues();
		expect(imageWorker.concurrency).toBe(0);
	});

	test("server rescue overrides even fixed concurrency while rescuing, except protected workers", async () => {
		// Pin the host-derived concurrency so the protected worker's expected value is a literal.
		activeStubs.push(stubMethod(systemResourcesService, "getHeavySubprocessConcurrency", () => 3));
		const builtInWorkers = await loadBuiltInWorkers();
		const libraryScan = builtInWorkers.find((w) => w.id === "library-scan");
		const streamInit = builtInWorkers.find((w) => w.id === "stream-init");
		if (!(libraryScan && streamInit)) throw new Error("Required worker definitions not found");

		// Normal operation: fixed definition concurrency applies (raw definition)
		expect(libraryScan?.concurrency).toBe(1);

		// Registry normalization is where the rescue override hooks in. Dynamic import:
		// a static one would start module evaluation at worker-registry and hit a TDZ
		// cycle (worker-registry → resource-allocator → streaming → worker.service).
		const { WorkerRegistryService } = await import("./core/worker-registry.service");
		const registry = new WorkerRegistryService();
		registry.register(libraryScan);
		registry.register(streamInit);
		// Before the rescue is simulated, the protected worker runs at the pinned auto allocation.
		expect(registry.get("stream-init")?.concurrency).toBe(3);

		const rescueSpy = spyOn(serverRescueService, "getRescueAllocation").mockImplementation((workerId: string) =>
			workerId === "stream-init" ? undefined : { allocated: 0, throttled: true, reason: "server_rescue" },
		);

		try {
			expect(registry.get("library-scan")?.concurrency).toBe(0);
			// Protected from rescue: its hardware-derived concurrency is never throttled to zero.
			expect(registry.get("stream-init")?.concurrency).toBe(3);
		} finally {
			rescueSpy.mockRestore();
		}

		expect(registry.get("library-scan")?.concurrency).toBe(1);
	});
});

// The settings store and the resource service are process-global — never leak overrides into other test files.
afterEach(() => {
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.clearRuntimeValues();
});
