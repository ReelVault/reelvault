import { describe, expect, test } from "bun:test";

import type { TaskTrigger } from "@reelvault/sdk/common";
import { sql } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { workerSchedulesRepository } from "./worker-schedules.repository";

const { client } = useTestDatabase();

function nextRunAtSeconds(): Record<string, number | null> {
	const rows = client().all<{ worker_id: string; next_run_at: number | null }>(
		sql`SELECT worker_id, next_run_at FROM worker_schedules ORDER BY worker_id`,
	);

	return Object.fromEntries(rows.map((row) => [row.worker_id, row.next_run_at]));
}

describe("workerSchedulesRepository.getAllTriggers", () => {
	test("a legacy non-empty trigger list without the flag still counts as an override", async () => {
		const triggers: TaskTrigger[] = [{ id: "legacy-trigger", type: "interval", intervalMinutes: 15 }];
		await client().insert(schema.workerSchedules).values({
			id: "legacy-schedule",
			workerId: "legacy",
			triggers,
			hasTriggerOverride: false,
		});

		const allTriggers = await workerSchedulesRepository.getAllTriggers();

		expect(allTriggers.get("legacy")).toEqual({ triggers, hasTriggerOverride: true });
	});
});

describe("workerSchedulesRepository.getAllScheduleDeadlines", () => {
	test("returns exactly the tick inputs (workerId, nextRunAt, isEnabled) for every enabled and paused row", async () => {
		const due = new Date("2026-01-01T00:00:00Z");
		const future = new Date("2026-02-01T00:00:00Z");
		await client()
			.insert(schema.workerSchedules)
			.values([
				{
					id: "sched-due",
					workerId: "w-due",
					triggers: [{ id: "t1", type: "interval", intervalMinutes: 30 }],
					hasTriggerOverride: true,
					isEnabled: true,
					nextRunAt: due,
					lastError: "boom",
				},
				{ id: "sched-future", workerId: "w-future", triggers: [], hasTriggerOverride: false, isEnabled: true, nextRunAt: future },
				{ id: "sched-null", workerId: "w-null", triggers: [], hasTriggerOverride: false, isEnabled: true, nextRunAt: null },
				{ id: "sched-paused-due", workerId: "w-paused-due", triggers: [], hasTriggerOverride: false, isEnabled: false, nextRunAt: due },
				{ id: "sched-paused-null", workerId: "w-paused-null", triggers: [], hasTriggerOverride: false, isEnabled: false, nextRunAt: null },
			]);

		const deadlines = await workerSchedulesRepository.getAllScheduleDeadlines();

		expect(deadlines.size).toBe(5);
		expect(deadlines.get("w-due")).toEqual({ workerId: "w-due", nextRunAt: due, isEnabled: true });
		expect(deadlines.get("w-future")).toEqual({ workerId: "w-future", nextRunAt: future, isEnabled: true });
		expect(deadlines.get("w-null")).toEqual({ workerId: "w-null", nextRunAt: null, isEnabled: true });
		expect(deadlines.get("w-paused-due")).toEqual({ workerId: "w-paused-due", nextRunAt: due, isEnabled: false });
		expect(deadlines.get("w-paused-null")).toEqual({ workerId: "w-paused-null", nextRunAt: null, isEnabled: false });
		expect(deadlines.get("w-missing")).toBeUndefined();
		// The projection carries no trigger or telemetry columns.
		expect(Object.keys(deadlines.get("w-due") ?? {}).toSorted()).toEqual(["isEnabled", "nextRunAt", "workerId"]);
	});
});

describe("workerSchedulesRepository.setNextRunAtMany", () => {
	test("upserts armed deadlines, clears an existing deadline, and creates no row for a null one", async () => {
		await workerSchedulesRepository.setNextRunAt("w-1", new Date("2026-01-01T00:00:00Z"));
		await workerSchedulesRepository.setNextRunAt("w-3", new Date("2026-01-01T00:00:00Z"));

		const first = new Date("2026-02-01T00:00:00Z");
		const second = new Date("2026-03-01T00:00:00Z");
		await workerSchedulesRepository.setNextRunAtMany([
			{ workerId: "w-1", nextRunAt: first },
			{ workerId: "w-2", nextRunAt: second },
			{ workerId: "w-3", nextRunAt: null },
			{ workerId: "w-4", nextRunAt: null },
		]);

		expect(nextRunAtSeconds()).toEqual({
			"w-1": Math.floor(first.getTime() / 1000),
			"w-2": Math.floor(second.getTime() / 1000),
			"w-3": null,
		});
	});
});
