import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import type { AddWorkerItemOptions, TaskTrigger, WorkerDefinition } from "@reelvault/sdk/common";

import { serverConfig } from "@/config/server/server.config";
import { MINUTE } from "@/config/server/server.constants";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { databaseMaintenanceRepository } from "@/repositories/admin/database-maintenance.repository";
import type { EnqueueManyOptions } from "@/repositories/workers/worker-jobs/intake.repository";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { workerSchedulesRepository } from "@/repositories/workers/worker-schedules.repository";
import { backupManifestPath, writeBackupManifest } from "@/services/admin/database/backup-manifest.utils";
import { databaseBackupService } from "@/services/admin/database/database-backup.service";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../tests/helpers/wait.helper";
import { createMockWorkerRuntime, restoreWorkerRuntime } from "../../../tests/helpers/worker-runtime.helper";
import { WorkerQueueService } from "./worker-queue.service";
import { WorkerSchedulerService } from "./worker-scheduler.service";
import { getWorkerRuntime, setWorkerRuntime } from "./worker.runtime";

// Schedules, queued jobs, operations and last-run records run against the migrated test database.
// Worker definitions are fixtures injected through the runtime registry, and the pool (running
// worker threads) stays a no-op. Stubbed: the job stats aggregate, which is cached process-wide
// for 5 s with no invalidation, so a real read would return whatever ran last.
const db = useTestDatabase();

// Anchor chosen away from daily-trigger times and on a clean interval boundary
// (epoch minute 3_000_000 is divisible by 30, 10, 15, 60).
const ANCHOR_MINUTE = 3_000_000;
const ANCHOR = new Date(ANCHOR_MINUTE * MINUTE);

let defs: WorkerDefinition[] = [];
const activeStubs: Array<{ restore(): void }> = [];

function def(id: string, overrides: Partial<WorkerDefinition> = {}): WorkerDefinition {
	return {
		id,
		handler: async () => undefined,
		defaultTriggers: [],
		...overrides,
	};
}

/** Queued jobs as (worker, dedupe key), ordered by worker so assertions don't depend on insert order. */
async function queuedJobs(): Promise<Array<{ workerId: string; dedupeKey: string | null }>> {
	const rows = await db.client().select().from(schema.workerJobs);

	return rows.map((job) => ({ workerId: job.workerId, dedupeKey: job.dedupeKey })).toSorted((a, b) => a.workerId.localeCompare(b.workerId));
}

async function nextRunOf(workerId: string): Promise<Date | null | undefined> {
	return (await workerSchedulesRepository.getSchedule(workerId))?.nextRunAt;
}

beforeEach(() => {
	defs = [];
	setWorkerRuntime({
		...createMockWorkerRuntime({
			registry: {
				getAll: () => defs,
				get: (id: string) => defs.find((d) => d.id === id),
				has: (id: string) => defs.some((d) => d.id === id),
			},
		}),
		queue: new WorkerQueueService(),
	});
});

afterEach(() => {
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
	restoreWorkerRuntime();
});

describe("WorkerSchedulerService.evaluateTriggers", () => {
	test("fires a startup trigger once, on the first evaluation", async () => {
		defs = [def("w-startup", { defaultTriggers: [{ id: "t1", type: "startup" }] }), def("w-plain")];

		const scheduler = new WorkerSchedulerService();
		await scheduler.evaluateTriggers(ANCHOR);

		expect(await queuedJobs()).toEqual([{ workerId: "w-startup", dedupeKey: `startup:${ANCHOR_MINUTE}` }]);

		// A later minute must not re-fire the startup trigger.
		await scheduler.evaluateTriggers(new Date((ANCHOR_MINUTE + 1) * MINUTE));
		expect(await queuedJobs()).toHaveLength(1);
	});

	test("retries a startup trigger whose enqueue failed, then never runs it again", async () => {
		const worker = def("w-startup-retry", {
			defaultTriggers: [{ id: "t-retry", type: "startup" }],
			// A payload that cannot be serialized makes the real enqueue reject.
			schedule: { cron: "0 4 * * *", data: { attempt: 1n } },
		});
		defs = [worker];
		const scheduler = new WorkerSchedulerService();

		await scheduler.evaluateTriggers(ANCHOR);
		expect(await queuedJobs()).toEqual([]);

		// The next pass retries the failed startup once, under its own minute key.
		defs = [{ ...worker, schedule: { cron: "0 4 * * *", data: { attempt: 1 } } }];
		await scheduler.evaluateTriggers(new Date((ANCHOR_MINUTE + 1) * MINUTE));
		expect(await queuedJobs()).toEqual([{ workerId: "w-startup-retry", dedupeKey: `startup:${ANCHOR_MINUTE + 1}` }]);

		// The startup succeeded, so later passes do not run it again.
		await scheduler.evaluateTriggers(new Date((ANCHOR_MINUTE + 2) * MINUTE));
		expect(await queuedJobs()).toHaveLength(1);
	});

	test("arms a deadline on first sight without firing it", async () => {
		defs = [def("w-daily", { defaultTriggers: [{ id: "t2", type: "daily", timeOfDay: timeOfDayAt(ANCHOR_MINUTE + 3) }] })];

		await new WorkerSchedulerService().evaluateTriggers(ANCHOR);

		expect(await queuedJobs()).toEqual([]);
		expect(await nextRunOf("w-daily")).toEqual(new Date((ANCHOR_MINUTE + 3) * MINUTE));
	});

	test("fires an overdue deadline once after downtime and re-arms it past now", async () => {
		defs = [def("w-interval", { defaultTriggers: [{ id: "t3", type: "interval", intervalMinutes: 30 }] })];
		// Deadline from before a long outage — well past due at the anchor.
		const overdue = new Date((ANCHOR_MINUTE - 60) * MINUTE);
		await workerSchedulesRepository.setNextRunAt("w-interval", overdue);

		await new WorkerSchedulerService().evaluateTriggers(ANCHOR);

		// Exactly one catch-up run (no minute replay flood), then the next boundary after `now`.
		// The dedupe key belongs to the worker, not the due timestamp: a long run must
		// not accumulate a duplicate for every interval it misses.
		expect(await queuedJobs()).toEqual([{ workerId: "w-interval", dedupeKey: "schedule:w-interval" }]);
		expect(await nextRunOf("w-interval")).toEqual(new Date((ANCHOR_MINUTE + 30) * MINUTE));
	});

	test("a long-running schedule does not pile up a queued run for every missed interval", async () => {
		defs = [def("w-slow", { defaultTriggers: [{ id: "t4", type: "interval", intervalMinutes: 1 }] })];
		const overdue = new Date((ANCHOR_MINUTE - 2) * MINUTE);
		await workerSchedulesRepository.setNextRunAt("w-slow", overdue);
		const scheduler = new WorkerSchedulerService();

		await scheduler.evaluateTriggers(ANCHOR);
		expect(await queuedJobs()).toHaveLength(1);

		// The first run is still queued; a later tick must not add a second copy.
		await scheduler.evaluateTriggers(new Date((ANCHOR_MINUTE + 1) * MINUTE));
		expect(await queuedJobs()).toHaveLength(1);
	});

	test("a schedule whose payload cannot be stored keeps its deadline due for the next tick", async () => {
		// A payload that cannot be serialized makes the real enqueue reject.
		defs = [def("w-broken", { schedule: { cron: "0 4 * * *", data: { attempt: 1n } } })];
		const overdue = new Date((ANCHOR_MINUTE - 60) * MINUTE);
		await workerSchedulesRepository.setNextRunAt("w-broken", overdue);

		await new WorkerSchedulerService().evaluateTriggers(ANCHOR);

		// Nothing was queued and the deadline was not advanced, so the next tick retries.
		expect(await queuedJobs()).toEqual([]);
		expect(await nextRunOf("w-broken")).toEqual(overdue);
	});

	test("a worker without triggers gets no deadline and no schedule row", async () => {
		defs = [def("w-plain")];

		const scheduler = new WorkerSchedulerService();
		await scheduler.evaluateTriggers(ANCHOR);
		await scheduler.evaluateTriggers(new Date((ANCHOR_MINUTE + 1) * MINUTE));

		expect(await workerSchedulesRepository.getSchedule("w-plain")).toBeUndefined();
		expect(await queuedJobs()).toEqual([]);
	});

	test("fires the due minute once, however often the pass runs within it", async () => {
		defs = [def("w-interval", { defaultTriggers: [{ id: "t4", type: "interval", intervalMinutes: 30 }] })];

		const scheduler = new WorkerSchedulerService();
		// First evaluation arms the deadline (next 30-minute boundary = the anchor).
		await scheduler.evaluateTriggers(new Date((ANCHOR_MINUTE - 1) * MINUTE));
		await scheduler.evaluateTriggers(ANCHOR);
		await scheduler.evaluateTriggers(ANCHOR);
		await scheduler.evaluateTriggers(new Date(ANCHOR.getTime() + 20_000)); // same minute, 20 s later

		expect(await queuedJobs()).toEqual([{ workerId: "w-interval", dedupeKey: "schedule:w-interval" }]);
	});
});

describe("WorkerSchedulerService scheduled enqueue", () => {
	test("removes the fresh operation when a scheduled enqueue loses the dedupe race", async () => {
		defs = [def("w-race", { defaultTriggers: [{ id: "t-race", type: "interval", intervalMinutes: 30 }] })];
		// The winning row exists, but the scheduler's pre-check misses it — the window
		// between `findActive` and the insert where another path enqueued the same key.
		await db
			.client()
			.insert(schema.workerJobs)
			.values({
				id: "job-race-winner",
				workerId: "w-race",
				data: "{}",
				status: "pending",
				dedupeKey: "schedule:w-race",
				runAt: new Date((ANCHOR_MINUTE - 60) * MINUTE),
			});
		await workerSchedulesRepository.setNextRunAt("w-race", new Date((ANCHOR_MINUTE - 60) * MINUTE));
		activeStubs.push(stubMethod(getWorkerRuntime().queue, "findActive", async () => undefined));

		await new WorkerSchedulerService().evaluateTriggers(ANCHOR);

		// The enqueue attached to the winner's row, so the operation it created has no jobs.
		expect(await db.client().select().from(schema.workerOperations)).toEqual([]);
		expect(await queuedJobs()).toEqual([{ workerId: "w-race", dedupeKey: "schedule:w-race" }]);
	});
});

describe("WorkerSchedulerService pause and resume", () => {
	test("a paused worker fires neither its startup trigger nor an overdue deadline", async () => {
		defs = [def("w-paused", { defaultTriggers: [{ id: "t4", type: "startup" }] })];
		await workerSchedulesRepository.setEnabled("w-paused", false);
		await workerSchedulesRepository.setNextRunAt("w-paused", new Date((ANCHOR_MINUTE - 60) * MINUTE));

		await new WorkerSchedulerService().evaluateTriggers(ANCHOR);

		expect(await queuedJobs()).toEqual([]);
	});

	test("resuming re-arms the deadline from now instead of replaying the paused period", async () => {
		defs = [def("w-resumed", { defaultTriggers: [{ id: "t5", type: "interval", intervalMinutes: 30 }] })];
		await workerSchedulesRepository.setEnabled("w-resumed", false);
		await workerSchedulesRepository.setNextRunAt("w-resumed", new Date(0));

		const before = Date.now();
		const state = await new WorkerSchedulerService().setScheduleEnabled("w-resumed", true);

		// The new deadline is the next interval boundary after now, not the stale one from the paused period.
		const resumedAt = Date.parse(state.nextRunAt ?? "");
		expect(state).toMatchObject({ workerId: "w-resumed", enabled: true });
		expect(resumedAt).toBeGreaterThan(before);
		expect(resumedAt).toBeLessThanOrEqual(before + 30 * MINUTE);
		expect((await nextRunOf("w-resumed"))?.getTime()).toBe(resumedAt);
		expect(await queuedJobs()).toEqual([]);
	});

	test("pausing stores the flag and reports no next run", async () => {
		defs = [def("w-off")];

		const state = await new WorkerSchedulerService().setScheduleEnabled("w-off", false);

		expect(state).toEqual({ workerId: "w-off", enabled: false, nextRunAt: null });
		expect((await workerSchedulesRepository.getSchedule("w-off"))?.isEnabled).toBe(false);
	});

	test("an unknown worker cannot be paused", async () => {
		await expect(new WorkerSchedulerService().setScheduleEnabled("missing", false)).rejects.toMatchObject({ code: "worker.not_found" });
	});

	test("paused workers summarise without a next run", async () => {
		defs = [def("w-off-summary"), def("w-on-summary", { defaultTriggers: [{ id: "t6", type: "interval", intervalMinutes: 30 }] })];
		await workerSchedulesRepository.setEnabled("w-off-summary", false);
		await workerSchedulesRepository.setNextRunAt("w-off-summary", ANCHOR);
		await workerSchedulesRepository.setNextRunAt("w-on-summary", ANCHOR);

		const summaries = await new WorkerSchedulerService().listWorkerSummaries();
		const byId = new Map(summaries.map((summary) => [summary.id, summary]));

		expect(byId.get("w-off-summary")).toMatchObject({ scheduleEnabled: false });
		expect(byId.get("w-off-summary")).not.toHaveProperty("nextRunAt");
		expect(byId.get("w-on-summary")).toMatchObject({ scheduleEnabled: true, nextRunAt: ANCHOR.toISOString() });
	});
});

describe("WorkerSchedulerService trigger management", () => {
	test("custom triggers replace the definition defaults and re-arm the deadline", async () => {
		defs = [def("w-x", { defaultTriggers: [{ id: "t5", type: "startup" }] })];
		const scheduler = new WorkerSchedulerService();

		await scheduler.updateWorkerTriggers("w-x", [{ id: "c1", type: "daily", timeOfDay: "04:30" }]);
		expect(scheduler.getTriggersForWorker("w-x")).toEqual([{ id: "c1", type: "daily", timeOfDay: "04:30" }]);
		expect(await workerSchedulesRepository.getSchedule("w-x")).toMatchObject({
			triggers: [{ id: "c1", type: "daily", timeOfDay: "04:30" }],
			hasTriggerOverride: true,
		});

		// The stored deadline is the next local 04:30, which is in the future.
		const armed = await nextRunOf("w-x");
		expect([armed?.getHours(), armed?.getMinutes()]).toEqual([4, 30]);
		expect(armed?.getTime()).toBeGreaterThan(Date.now());

		// The custom trigger replaced the startup default — no startup firing anymore.
		await scheduler.evaluateTriggers(ANCHOR);
		expect(await queuedJobs()).toEqual([]);
	});

	test.each(["24:00", "12:60", "25:99"])("refuses the non-existent daily time %s", async (timeOfDay) => {
		defs = [def("w-time")];
		const scheduler = new WorkerSchedulerService();

		await expect(scheduler.updateWorkerTriggers("w-time", [{ id: "bad-time", type: "daily", timeOfDay }])).rejects.toMatchObject({
			category: "validation",
			code: "worker.schedule_time_invalid",
		});
		expect(await workerSchedulesRepository.getSchedule("w-time")).toBeUndefined();
	});

	test("refuses a weekly trigger with a non-existent time", async () => {
		defs = [def("w-time")];
		const scheduler = new WorkerSchedulerService();

		await expect(
			scheduler.updateWorkerTriggers("w-time", [{ id: "bad-weekly", type: "weekly", timeOfDay: "24:00", dayOfWeek: 3 }]),
		).rejects.toMatchObject({ category: "validation", code: "worker.schedule_time_invalid" });
		expect(await workerSchedulesRepository.getSchedule("w-time")).toBeUndefined();
	});

	test("stores the boundary times of a daily trigger and a weekly trigger", async () => {
		defs = [def("w-time")];
		const triggers: TaskTrigger[] = [
			{ id: "midnight", type: "daily", timeOfDay: "00:00" },
			{ id: "last-minute", type: "daily", timeOfDay: "23:59" },
			{ id: "weekly", type: "weekly", timeOfDay: "23:59", dayOfWeek: 3 },
		];
		const scheduler = new WorkerSchedulerService();

		await scheduler.updateWorkerTriggers("w-time", triggers);

		expect((await workerSchedulesRepository.getSchedule("w-time"))?.triggers).toEqual(triggers);
		expect(scheduler.getTriggersForWorker("w-time")).toEqual(triggers);
	});

	test("updateWorkerTriggers refuses malformed triggers and stores none of them", async () => {
		defs = [def("w-y")];
		const scheduler = new WorkerSchedulerService();

		await expect(scheduler.updateWorkerTriggers("w-y", [{ id: "bad", type: "daily" }])).rejects.toMatchObject({
			code: "worker.schedule_time_invalid",
		});
		await expect(
			scheduler.updateWorkerTriggers("w-y", [{ id: "bad", type: "weekly", timeOfDay: "04:30", dayOfWeek: 7 }]),
		).rejects.toMatchObject({ code: "worker.schedule_day_invalid" });
		await expect(scheduler.updateWorkerTriggers("w-y", [{ id: "bad", type: "interval", intervalMinutes: 0 }])).rejects.toMatchObject({
			code: "worker.schedule_interval_invalid",
		});
		await expect(scheduler.updateWorkerTriggers("missing", [])).rejects.toMatchObject({ code: "worker.not_found" });

		expect(await workerSchedulesRepository.getSchedule("w-y")).toBeUndefined();

		await scheduler.updateWorkerTriggers("w-y", [{ id: "ok", type: "interval", intervalMinutes: 15 }]);
		expect((await workerSchedulesRepository.getSchedule("w-y"))?.triggers).toEqual([{ id: "ok", type: "interval", intervalMinutes: 15 }]);
		expect(scheduler.getTriggersForWorker("w-y")).toEqual([{ id: "ok", type: "interval", intervalMinutes: 15 }]);
	});

	test("assigns and persists server-owned ids to triggers submitted without one", async () => {
		defs = [def("w-generated-triggers")];
		const scheduler = new WorkerSchedulerService();

		const updated = await scheduler.updateWorkerTriggers("w-generated-triggers", [
			{ type: "daily", timeOfDay: "04:30" },
			{ type: "interval", intervalMinutes: 15 },
		]);

		expect(updated).toEqual([
			{ id: "trigger-1", type: "daily", timeOfDay: "04:30" },
			{ id: "trigger-2", type: "interval", intervalMinutes: 15 },
		]);
		expect(scheduler.getTriggersForWorker("w-generated-triggers")).toEqual(updated);
		expect((await workerSchedulesRepository.getSchedule("w-generated-triggers"))?.triggers).toEqual(updated);
		const summaries = await scheduler.listWorkerSummaries();
		expect(summaries.find((summary) => summary.id === "w-generated-triggers")?.triggers).toEqual(updated);
	});

	test("assigns generated trigger ids around explicit ids in the same list", async () => {
		defs = [def("w-explicit-trigger")];

		const updated = await new WorkerSchedulerService().updateWorkerTriggers("w-explicit-trigger", [
			{ type: "startup" },
			{ id: "trigger-1", type: "daily", timeOfDay: "04:30" },
		]);

		expect(updated).toEqual([
			{ id: "trigger-2", type: "startup" },
			{ id: "trigger-1", type: "daily", timeOfDay: "04:30" },
		]);
	});

	test("a definition trigger without an id is summarised with a server-owned id", async () => {
		defs = [def("w-default-no-id", { defaultTriggers: [{ type: "startup" }] })];

		const summaries = await new WorkerSchedulerService().listWorkerSummaries();

		expect(summaries.find((summary) => summary.id === "w-default-no-id")?.triggers).toEqual([{ id: "trigger-1", type: "startup" }]);
	});
});

describe("WorkerSchedulerService trigger overrides", () => {
	// A schedule row written by an older server still carries the removed field
	// as JSON; the row type already speaks the current contract.
	const legacyStored: TaskTrigger[] = [
		{ id: "legacy", type: "daily", timeOfDay: "04:30", maxRuntimeMinutes: 45 },
	] as unknown as TaskTrigger[];

	test("a stored legacy trigger never round-trips its removed field on read", async () => {
		defs = [def("w-legacy")];
		await workerSchedulesRepository.setTriggers("w-legacy", legacyStored);

		const scheduler = new WorkerSchedulerService();
		await scheduler.init();
		try {
			expect(scheduler.getTriggersForWorker("w-legacy")).toEqual([{ id: "legacy", type: "daily", timeOfDay: "04:30" }]);
			const summaries = await scheduler.listWorkerSummaries();
			expect(summaries.find((summary) => summary.id === "w-legacy")?.triggers).toEqual([
				{ id: "legacy", type: "daily", timeOfDay: "04:30" },
			]);
		} finally {
			scheduler.dispose();
		}
	});

	test("updating triggers with a legacy field stores and returns it stripped", async () => {
		defs = [def("w-legacy-update")];
		const scheduler = new WorkerSchedulerService();

		const updated = await scheduler.updateWorkerTriggers("w-legacy-update", legacyStored);

		expect(updated).toEqual([{ id: "legacy", type: "daily", timeOfDay: "04:30" }]);
		expect((await workerSchedulesRepository.getSchedule("w-legacy-update"))?.triggers).toEqual([
			{ id: "legacy", type: "daily", timeOfDay: "04:30" },
		]);
	});

	test("clearing every trigger stores an empty override that survives a restart", async () => {
		defs = [def("w-cleared", { defaultTriggers: [{ id: "default-daily", type: "daily", timeOfDay: "04:30" }] })];
		const scheduler = new WorkerSchedulerService();
		await scheduler.updateWorkerTriggers("w-cleared", [{ id: "c1", type: "interval", intervalMinutes: 15 }]);

		expect(await scheduler.updateWorkerTriggers("w-cleared", [])).toEqual([]);
		expect(scheduler.getTriggersForWorker("w-cleared")).toEqual([]);
		expect(await workerSchedulesRepository.getSchedule("w-cleared")).toMatchObject({
			triggers: [],
			hasTriggerOverride: true,
			nextRunAt: null,
		});

		// A pass after the clear arms no deadline from the definition defaults.
		await scheduler.evaluateTriggers(ANCHOR);
		expect(await queuedJobs()).toEqual([]);
		expect(await nextRunOf("w-cleared")).toBeNull();

		const restarted = new WorkerSchedulerService();
		await restarted.init();
		try {
			expect(restarted.getTriggersForWorker("w-cleared")).toEqual([]);
		} finally {
			restarted.dispose();
		}
	});

	test("a telemetry-only schedule row still uses the definition defaults", async () => {
		const defaults: TaskTrigger[] = [{ id: "default-interval", type: "interval", intervalMinutes: 30 }];
		defs = [def("w-telemetry", { defaultTriggers: defaults })];
		// Created by a deadline write, not a trigger update: its empty list is not an override.
		await workerSchedulesRepository.setNextRunAt("w-telemetry", new Date(Date.now() + MINUTE));

		const scheduler = new WorkerSchedulerService();
		await scheduler.init();
		try {
			expect(scheduler.getTriggersForWorker("w-telemetry")).toEqual(defaults);
			expect(await workerSchedulesRepository.getSchedule("w-telemetry")).toMatchObject({
				triggers: [],
				hasTriggerOverride: false,
			});
		} finally {
			scheduler.dispose();
		}
	});
});

describe("WorkerSchedulerService.runWorkerManually", () => {
	test("enqueues a manual run under the manual dedupe key at the highest priority", async () => {
		defs = [def("w-manual")];

		const result = await new WorkerSchedulerService().runWorkerManually("w-manual", { force: true });

		const [job] = await db.client().select().from(schema.workerJobs);
		expect(job).toMatchObject({
			id: result.jobId,
			workerId: "w-manual",
			dedupeKey: "manual:w-manual",
			priority: -10,
			status: "pending",
			operationId: result.operationId,
		});
		const operations = await db.client().select().from(schema.workerOperations);
		expect(operations).toEqual([expect.objectContaining({ id: result.operationId, type: "w-manual" })]);
	});

	test("rejects a second manual run while one is active", async () => {
		defs = [def("w-manual")];
		const scheduler = new WorkerSchedulerService();
		await scheduler.runWorkerManually("w-manual");

		await expect(scheduler.runWorkerManually("w-manual")).rejects.toMatchObject({
			category: "conflict",
			code: "worker.manual_task_active",
		});
		expect(await queuedJobs()).toHaveLength(1);
	});

	test("removes the operation when the payload cannot be stored", async () => {
		defs = [def("w-manual")];

		// A payload that cannot be serialized makes the real enqueue reject.
		await expect(new WorkerSchedulerService().runWorkerManually("w-manual", { attempt: 1n })).rejects.toBeInstanceOf(TypeError);

		expect(await queuedJobs()).toEqual([]);
		expect(await db.client().select().from(schema.workerOperations)).toEqual([]);
	});
});

describe("WorkerSchedulerService.runWorkerCategoryManually", () => {
	test("runs each category member without a pending manual task, in id order", async () => {
		defs = [
			def("w-b", { category: "database_optimization" }),
			def("w-a", { category: "database_optimization" }),
			def("w-other", { category: "system" }),
			def("w-busy", { category: "database_optimization" }),
		];
		const scheduler = new WorkerSchedulerService();
		await scheduler.runWorkerManually("w-busy");

		const result = await scheduler.runWorkerCategoryManually("database_optimization");

		// Sorted deterministically, category-filtered, and the busy member skipped.
		expect(result.started.map((entry) => entry.workerId)).toEqual(["w-a", "w-b"]);
		expect(result.skipped).toEqual([{ workerId: "w-busy", reason: "already_pending_or_running" }]);
		expect(await queuedJobs()).toEqual([
			{ workerId: "w-a", dedupeKey: "manual:w-a" },
			{ workerId: "w-b", dedupeKey: "manual:w-b" },
			{ workerId: "w-busy", dedupeKey: "manual:w-busy" },
		]);
	});

	test("returns an empty result for a category without registered members", async () => {
		defs = [def("w-plain")];

		const result = await new WorkerSchedulerService().runWorkerCategoryManually("file_cleanup");

		expect(result).toEqual({ success: true, started: [], skipped: [] });
	});
});

describe("WorkerSchedulerService.runWorkerCategoryManually order and failure outcomes", () => {
	test("keeps started and skipped in member order when enqueues finish out of order", async () => {
		defs = [
			def("w-e", { category: "database_optimization" }),
			def("w-d", { category: "database_optimization" }),
			def("w-a", { category: "database_optimization" }),
			def("w-b", { category: "database_optimization" }),
			def("w-c", { category: "database_optimization" }),
		];
		const scheduler = new WorkerSchedulerService();
		await scheduler.runWorkerManually("w-b");
		await scheduler.runWorkerManually("w-d");
		// Delay the real enqueues so completion order (w-e, w-c, w-a) is the
		// reverse of member order: a completion-ordered result would scramble.
		const queue = getWorkerRuntime().queue;
		const originalEnqueue = queue.enqueue.bind(queue);
		const delays = new Map([
			["w-a", 90],
			["w-c", 60],
			["w-e", 30],
		]);
		activeStubs.push(
			stubMethod(
				queue,
				"enqueue",
				async (workerId: string, data: unknown, options?: AddWorkerItemOptions, intakeOptions?: EnqueueManyOptions) => {
					await Bun.sleep(delays.get(workerId) ?? 0);

					return originalEnqueue(workerId, data, options, intakeOptions);
				},
			),
		);

		const result = await scheduler.runWorkerCategoryManually("database_optimization");

		const rows = await db.client().select().from(schema.workerJobs);
		const expectedStarted = ["w-a", "w-c", "w-e"].flatMap((workerId) => {
			const row = rows.find((candidate) => candidate.workerId === workerId);

			return row ? [{ workerId, jobId: row.id }] : [];
		});
		expect(result.started).toEqual(expectedStarted);
		expect(result.skipped).toEqual([
			{ workerId: "w-b", reason: "already_pending_or_running" },
			{ workerId: "w-d", reason: "already_pending_or_running" },
		]);
		expect(await queuedJobs()).toEqual([
			{ workerId: "w-a", dedupeKey: "manual:w-a" },
			{ workerId: "w-b", dedupeKey: "manual:w-b" },
			{ workerId: "w-c", dedupeKey: "manual:w-c" },
			{ workerId: "w-d", dedupeKey: "manual:w-d" },
			{ workerId: "w-e", dedupeKey: "manual:w-e" },
		]);
	});

	test("skips a worker whose enqueue fails as enqueue_failed while the other members start in order", async () => {
		defs = [
			def("f-a", { category: "database_optimization" }),
			def("f-b", { category: "database_optimization" }),
			def("f-c", { category: "database_optimization" }),
		];
		const queue = getWorkerRuntime().queue;
		const originalEnqueue = queue.enqueue.bind(queue);
		activeStubs.push(
			stubMethod(queue, "enqueue", (workerId: string, data: unknown, options?: AddWorkerItemOptions, intakeOptions?: EnqueueManyOptions) =>
				workerId === "f-b" ? Promise.reject(new Error("enqueue boom")) : originalEnqueue(workerId, data, options, intakeOptions),
			),
		);

		const result = await new WorkerSchedulerService().runWorkerCategoryManually("database_optimization");

		expect(result.started.map((entry) => entry.workerId)).toEqual(["f-a", "f-c"]);
		expect(result.skipped).toEqual([{ workerId: "f-b", reason: "enqueue_failed" }]);
		expect(await queuedJobs()).toEqual([
			{ workerId: "f-a", dedupeKey: "manual:f-a" },
			{ workerId: "f-c", dedupeKey: "manual:f-c" },
		]);
		// The failed member leaves no operation behind.
		const operations = await db.client().select().from(schema.workerOperations);
		expect(operations.map((operation) => operation.type).toSorted()).toEqual(["f-a", "f-c"]);
	});

	test("starts nothing and skips every member in order when all already have a manual task", async () => {
		defs = [
			def("n-c", { category: "database_optimization" }),
			def("n-a", { category: "database_optimization" }),
			def("n-b", { category: "database_optimization" }),
		];
		const scheduler = new WorkerSchedulerService();
		await scheduler.runWorkerManually("n-a");
		await scheduler.runWorkerManually("n-b");
		await scheduler.runWorkerManually("n-c");

		const result = await scheduler.runWorkerCategoryManually("database_optimization");

		expect(result.started).toEqual([]);
		expect(result.skipped).toEqual([
			{ workerId: "n-a", reason: "already_pending_or_running" },
			{ workerId: "n-b", reason: "already_pending_or_running" },
			{ workerId: "n-c", reason: "already_pending_or_running" },
		]);
		expect(await queuedJobs()).toHaveLength(3);
	});
});

describe("WorkerSchedulerService.cancelWorker", () => {
	test("counts each cancelled job once, not once per view of the running row", async () => {
		defs = [def("w-cancel")];
		setWorkerRuntime({
			...createMockWorkerRuntime({
				registry: {
					getAll: () => defs,
					has: (id: string) => defs.some((d) => d.id === id),
				},
				pool: { cancelAllForWorker: () => 1 },
			}),
			queue: new WorkerQueueService(),
		});
		await db
			.client()
			.insert(schema.workerJobs)
			.values([
				{ id: "cancel-pending", workerId: "w-cancel", data: "{}", status: "pending", runAt: new Date() },
				{ id: "cancel-running", workerId: "w-cancel", data: "{}", status: "running", runAt: new Date() },
			]);

		const result = await new WorkerSchedulerService().cancelWorker("w-cancel");

		expect(result.cancelledCount).toBe(2);
	});
});

describe("WorkerSchedulerService.listWorkerSummaries", () => {
	test("merges definitions, live stats and last execution info", async () => {
		defs = [def("w-sum", { name: "Summarized", concurrency: 3, timeoutMs: 5_000 })];
		// Stats are a process-wide cached aggregate, so this test feeds the aggregate rows directly.
		activeStubs.push(
			stubMethod(workerJobRepository, "getStats", () =>
				Promise.resolve([
					{ workerId: "w-sum", status: "pending", count: 2 },
					{ workerId: "w-sum", status: "running", count: 1 },
					{ workerId: "w-sum", status: "completed", count: 10 },
					{ workerId: "w-sum", status: "failed", count: 1 },
				]),
			),
		);
		await workerSchedulesRepository.updateExecution("w-sum", {
			status: "completed",
			startedAt: new Date("2026-01-01T00:00:00.000Z"),
			completedAt: new Date("2026-01-01T00:01:00.000Z"),
			durationMs: 60_000,
		});

		const summaries = await new WorkerSchedulerService().listWorkerSummaries();

		expect(summaries).toHaveLength(1);
		expect(summaries[0]).toMatchObject({
			id: "w-sum",
			name: "Summarized",
			concurrency: 3,
			timeoutMs: 5_000,
			stats: { waiting: 2, active: 1, completed: 10, failed: 1 },
			lastExecution: {
				startedAt: "2026-01-01T00:00:00.000Z",
				status: "completed",
				completedAt: "2026-01-01T00:01:00.000Z",
				durationMs: 60_000,
			},
		});
	});

	test("reports a stored last-execution message as a stable code, never the message", async () => {
		defs = [def("w-err")];
		activeStubs.push(stubMethod(workerJobRepository, "getStats", () => Promise.resolve([])));
		await workerSchedulesRepository.updateExecution("w-err", {
			status: "failed",
			startedAt: new Date("2026-01-01T00:00:00.000Z"),
			completedAt: new Date("2026-01-01T00:01:00.000Z"),
			durationMs: 60_000,
			error: "ffmpeg exited 1: /mnt/media/private title.mkv",
		});

		const summaries = await new WorkerSchedulerService().listWorkerSummaries();

		expect(summaries[0]?.lastExecution?.error).toBe("worker.execution_failed");
	});
});

/** Races `work` against a deadline so a blocked init fails instead of hanging the file. */
async function withDeadline(work: Promise<void>, ms: number): Promise<"settled" | "timeout"> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), ms);
		timer.unref();
	});

	try {
		return await Promise.race([work.then(() => "settled" as const), timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

describe("WorkerSchedulerService.init backup heartbeat seed", () => {
	test("init does not wait for the newest-backup hash", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let seedCalled = false;
		activeStubs.push(
			stubMethod(databaseBackupService, "seedHeartbeatFromDisk", async () => {
				seedCalled = true;
				await gate;
			}),
		);
		const scheduler = new WorkerSchedulerService();

		try {
			// The seed is still held: init must settle anyway (listen is not delayed by the hash).
			expect(await withDeadline(scheduler.init(), 2_000)).toBe("settled");
			expect(seedCalled).toBe(true);
		} finally {
			release();
			scheduler.dispose();
		}
	});

	test("the deferred seed still lands the verified backup in the heartbeat", async () => {
		const backupsDir = serverConfig.paths.backups;
		const backupPath = join(backupsDir, "deferred-seed-probe.sqlite");
		const createdAt = "2026-03-04T05:06:07.000Z";
		const realSeed = databaseBackupService.seedHeartbeatFromDisk.bind(databaseBackupService);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});

		try {
			// The target folder of a VACUUM INTO must exist; nothing else in this file creates it.
			await mkdir(backupsDir, { recursive: true });
			await databaseMaintenanceRepository.backup(backupPath);
			await writeBackupManifest(backupPath, { createdAt });
			activeStubs.push(
				stubMethod(databaseBackupService, "seedHeartbeatFromDisk", async () => {
					await gate;
					await realSeed();
				}),
			);
			const scheduler = new WorkerSchedulerService();
			try {
				await scheduler.init();
				// Held behind the gate: nothing has been seeded yet.
				expect(databaseBackupService.getHeartbeat().lastSuccessAt).toBeNull();

				release();
				// Second argument is an attempt count (2 ms each), generous for a loaded host.
				await waitFor(() => databaseBackupService.getHeartbeat().lastSuccessAt !== null, 2_500);
				expect(databaseBackupService.getHeartbeat()).toEqual({ lastRunAt: createdAt, lastSuccessAt: createdAt, lastFailureAt: null });
			} finally {
				scheduler.dispose();
			}
		} finally {
			release();
			await rm(backupPath, { force: true });
			await rm(backupManifestPath(backupPath), { force: true });
		}
	});
});

describe("WorkerSchedulerService post-listen first pass", () => {
	test("init does not run the first trigger pass", async () => {
		defs = [def("w-deferred", { defaultTriggers: [{ id: "t1", type: "startup" }] })];
		const scheduler = new WorkerSchedulerService();
		try {
			await scheduler.init();

			// The pass is the listener's post-start work now: init must not enqueue it.
			expect(await queuedJobs()).toEqual([]);
		} finally {
			scheduler.dispose();
		}
	});

	test("the post-listen pass fires the startup trigger exactly once", async () => {
		defs = [def("w-deferred", { defaultTriggers: [{ id: "t1", type: "startup" }] })];
		const scheduler = new WorkerSchedulerService();
		try {
			await scheduler.init();
			// A second call while the first is in flight joins it instead of starting another pass.
			const pass = scheduler.startAfterListen(ANCHOR);
			const joined = scheduler.startAfterListen(ANCHOR);
			await scheduler.settle();
			await Promise.all([pass, joined]);
		} finally {
			scheduler.dispose();
		}

		expect(await queuedJobs()).toEqual([{ workerId: "w-deferred", dedupeKey: `startup:${ANCHOR_MINUTE}` }]);

		// A later minute must not re-fire the startup trigger.
		await scheduler.evaluateTriggers(new Date((ANCHOR_MINUTE + 1) * MINUTE));
		expect(await queuedJobs()).toHaveLength(1);
	});

	test("retries the startup triggers after a pass that failed before them", async () => {
		defs = [def("w-after-failure", { defaultTriggers: [{ id: "t1", type: "startup" }] })];
		const realGetDeadlines = workerSchedulesRepository.getAllScheduleDeadlines.bind(workerSchedulesRepository);
		let deadlineReads = 0;
		activeStubs.push(
			stubMethod(workerSchedulesRepository, "getAllScheduleDeadlines", async () => {
				deadlineReads += 1;
				if (deadlineReads === 1) throw new Error("deadline read failed");

				return await realGetDeadlines();
			}),
		);
		const scheduler = new WorkerSchedulerService();
		try {
			await scheduler.init();
			const pass = scheduler.startAfterListen(ANCHOR);
			await scheduler.settle();
			await pass;

			// The failed pass enqueued nothing...
			expect(await queuedJobs()).toEqual([]);

			// ...but it did not mark the startup triggers as run: the next tick retries them.
			await scheduler.evaluateTriggers(new Date((ANCHOR_MINUTE + 1) * MINUTE));
			expect(await queuedJobs()).toEqual([{ workerId: "w-after-failure", dedupeKey: `startup:${ANCHOR_MINUTE + 1}` }]);
		} finally {
			scheduler.dispose();
		}
	});

	test("settle waits for the pass that is still enqueueing", async () => {
		defs = [def("w-gated", { defaultTriggers: [{ id: "t1", type: "startup" }] })];
		const queue = getWorkerRuntime().queue;
		const originalEnqueue = queue.enqueue.bind(queue);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let enqueueStarted = false;
		activeStubs.push(
			stubMethod(queue, "enqueue", async (...args: Parameters<typeof originalEnqueue>) => {
				enqueueStarted = true;
				await gate;

				return originalEnqueue(...args);
			}),
		);
		const scheduler = new WorkerSchedulerService();
		try {
			await scheduler.init();
			const pass = scheduler.startAfterListen(ANCHOR);
			await waitFor(() => enqueueStarted);
			let settled = false;
			const settlement = scheduler.settle().then(() => {
				settled = true;
			});
			await Bun.sleep(10);
			expect(settled).toBeFalse();

			release();
			await settlement;
			await pass;
			expect(settled).toBeTrue();
		} finally {
			release();
			scheduler.dispose();
			await scheduler.settle();
		}
	});
});

/** HH:MM of the given epoch minute in the machine's local time — the daily
 * trigger matches local wall-clock hours, so the fixture must be built in the
 * same zone the code under test reads. */
function timeOfDayAt(minute: number): string {
	const at = new Date(minute * MINUTE);

	return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}
