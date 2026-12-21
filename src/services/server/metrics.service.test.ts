import { afterEach, describe, expect, jest, test } from "bun:test";

import { systemResourcesService } from "@/config/system-resources.service";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { databaseBackupService } from "@/services/admin/database/database-backup.service";

import { type MethodStub, stubMethod } from "../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { latestBackupSummaryCache, metricsService } from "./metrics.service";

useTestDatabase();

const stubs: MethodStub[] = [];

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	latestBackupSummaryCache.clear();
	pluginRegistry.clear();
});

/** The backup summary reads the backups directory; a scrape test only needs it quiet and empty. */
function stubBackupSummary(): void {
	stubs.push(stubMethod(databaseBackupService, "getLatestBackupSummary", () => Promise.resolve(null)));
	stubs.push(stubMethod(workerJobRepository, "getOldestPendingCreatedAt", () => Promise.resolve(undefined)));
}

describe("metrics worker queue series", () => {
	test("omits the queue series when the worker stats source fails, instead of reporting an empty queue", async () => {
		stubBackupSummary();
		stubs.push(stubMethod(workerJobRepository, "getStats", () => Promise.reject(new Error("worker jobs unavailable"))));

		const exposition = await metricsService.render();

		expect(exposition).not.toContain("reelvault_worker_queue_pending");
		expect(exposition).not.toContain("reelvault_worker_queue_running");
		expect(exposition).not.toContain("reelvault_worker_queue_failed");
		// The rest of the scrape still answers.
		expect(exposition).toContain("reelvault_libraries_total");
	});

	test("reports the queue depths the worker stats counted", async () => {
		stubBackupSummary();
		stubs.push(
			stubMethod(workerJobRepository, "getStats", () =>
				Promise.resolve([
					{ workerId: "library-scan", status: "pending" as const, count: 2 },
					{ workerId: "library-scan", status: "running" as const, count: 1 },
					{ workerId: "transcode", status: "failed" as const, count: 3 },
					{ workerId: "transcode", status: "failed" as const, count: 1 },
				]),
			),
		);

		const exposition = await metricsService.render();

		expect(exposition).toContain("reelvault_worker_queue_pending 2");
		expect(exposition).toContain("reelvault_worker_queue_running 1");
		expect(exposition).toContain("reelvault_worker_queue_failed 4");
	});
});

describe("metrics latest backup series", () => {
	test("reads the backups directory once for scrapes inside the cache window", async () => {
		let calls = 0;
		stubs.push(
			stubMethod(databaseBackupService, "getLatestBackupSummary", () => {
				calls++;

				return Promise.resolve({ createdAt: "2020-01-01T00:00:00.000Z", status: "valid" as const });
			}),
			stubMethod(workerJobRepository, "getOldestPendingCreatedAt", () => Promise.resolve(undefined)),
		);

		const first = await metricsService.render();
		const second = await metricsService.render();

		// The single directory read per window is the invariant the cache exists for.
		expect(calls).toBe(1);
		expect(first).toContain('reelvault_last_backup_status{status="valid"} 1');
		expect(second).toContain('reelvault_last_backup_status{status="valid"} 1');
	});

	test("omits the backup series instead of wedging the scrape when the summary never settles", async () => {
		stubs.push(
			stubMethod(
				databaseBackupService,
				"getLatestBackupSummary",
				() =>
					new Promise<never>(() => {
						// Never settles: the load deadline must cut the scrape's read off.
					}),
			),
			stubMethod(workerJobRepository, "getOldestPendingCreatedAt", () => Promise.resolve(undefined)),
		);

		const exposition = await metricsService.render();

		expect(exposition).not.toContain("reelvault_last_backup_");
		// The rest of the scrape still answers.
		expect(exposition).toContain("reelvault_libraries_total");
	});
});

describe("metrics gauge safety", () => {
	test("omits a gauge whose value is not finite instead of reporting zero", async () => {
		stubBackupSummary();
		stubs.push(
			stubMethod(workerJobRepository, "getStats", () => Promise.resolve([])),
			stubMethod(streamingManager, "getActiveSessions", () => Number.NaN),
			stubMethod(systemResourcesService, "detectAvailableCores", () => Number.POSITIVE_INFINITY),
		);

		const exposition = await metricsService.render();

		expect(exposition).not.toContain("reelvault_streams_active");
		expect(exposition).not.toContain("reelvault_process_cpu_cores");
		expect(exposition).toContain("reelvault_build_info");
	});
});

describe("metrics plugin hosting series", () => {
	test("reports the live hosting modes and the terminated plugin Workers", async () => {
		stubBackupSummary();
		pluginRegistry.begin({ id: "org.example.worker", name: "Worker", version: "1.0.0", entry: "./index.js", capabilities: [] });
		pluginRegistry.setRuntimeMode("org.example.worker", "worker");
		pluginRegistry.recordWorkerTermination();

		const exposition = await metricsService.render();

		// One HELP/TYPE per family: a second series must not repeat the header.
		expect(exposition.match(/# HELP reelvault_plugins_hosted /g)).toHaveLength(1);
		expect(exposition).toContain("# TYPE reelvault_plugins_hosted gauge");
		expect(exposition).toContain('reelvault_plugins_hosted{mode="worker"} 1');
		expect(exposition).toContain('reelvault_plugins_hosted{mode="in-process"} 0');
		expect(exposition).toContain("# TYPE reelvault_plugin_worker_terminations_total counter");
		expect(exposition).toContain("reelvault_plugin_worker_terminations_total 1");
	});
});

describe("metrics slow query counter", () => {
	test("exposes the database slow-query counter", async () => {
		stubBackupSummary();
		stubs.push(
			stubMethod(workerJobRepository, "getStats", () => Promise.resolve([])),
			stubMethod(databaseFactory, "getQueryStats", () => ({ queryCount: 10, slowQueryCount: 3 })),
		);

		const exposition = await metricsService.render();

		expect(exposition).toContain("reelvault_db_slow_queries 3");
	});
});

describe("metrics source deadlines", () => {
	test("omits a source that misses its deadline instead of stalling the scrape", async () => {
		stubBackupSummary();
		stubs.push(stubMethod(workerJobRepository, "getStats", () => Promise.resolve([])));
		stubs.push(
			stubMethod(
				librariesRepository,
				"count",
				() =>
					new Promise<never>(() => {
						// Never settles: the scrape deadline must cut this source off.
					}),
			),
		);
		jest.useFakeTimers();
		try {
			const pending = metricsService.render();
			await jest.advanceTimersByTimeAsync(5_000);
			const exposition = await pending;

			expect(exposition).not.toContain("reelvault_libraries_total");
			expect(exposition).toContain("reelvault_build_info");
		} finally {
			jest.useRealTimers();
		}
	});
});
