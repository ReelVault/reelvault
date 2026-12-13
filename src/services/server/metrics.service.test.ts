import { afterEach, describe, expect, test } from "bun:test";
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
