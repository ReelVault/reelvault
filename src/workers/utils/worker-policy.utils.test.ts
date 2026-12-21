import { describe, expect, test } from "bun:test";

import { computePluginJobRetryDelay, validateCronExpression } from "@reelvault/sdk/plugin";

import { DomainError } from "@/utils/errors/domain.errors";
import { assertCronExpression, computeNextRunAt, ensureTaskTriggerIds, normalizeTaskTriggers } from "@/workers/utils/worker-policy.utils";

/** The server's cron refusal for one expression, or null when it accepts it. */
function cronRefusal(expression: string): DomainError | null {
	try {
		assertCronExpression(expression);
	} catch (error) {
		if (error instanceof DomainError) return error;
		throw error;
	}

	return null;
}

// Cron and wall-clock dates are built with local constructors on purpose: the scheduler
// reads local fields, so the expectations hold in every time zone.

describe("computePluginJobRetryDelay", () => {
	test.each([
		{ label: "fixed backoff", attempts: 3, backoffType: "fixed", delay: 1000, expected: 1000 },
		{ label: "fixed backoff ignores a zero attempt count", attempts: 0, backoffType: "fixed", delay: 500, expected: 500 },
		{ label: "fixed backoff ignores a high attempt count", attempts: 10, backoffType: "fixed", delay: 500, expected: 500 },
		{ label: "exponential backoff on the first attempt", attempts: 1, backoffType: "exponential", delay: 1000, expected: 1000 },
		{ label: "exponential backoff doubles per attempt", attempts: 3, backoffType: "exponential", delay: 1000, expected: 4000 },
		{ label: "exponential backoff at attempt five", attempts: 5, backoffType: "exponential", delay: 1000, expected: 16000 },
		{ label: "exponential backoff at attempt ten", attempts: 10, backoffType: "exponential", delay: 1000, expected: 512000 },
		{ label: "exponential backoff is capped at one day", attempts: 100, backoffType: "exponential", delay: 1000, expected: 86_400_000 },
		{ label: "zero base delay stays zero for fixed backoff", attempts: 1, backoffType: "fixed", delay: 0, expected: 0 },
		{ label: "zero base delay stays zero for exponential backoff", attempts: 5, backoffType: "exponential", delay: 0, expected: 0 },
	] as const)("$label", ({ attempts, backoffType, delay, expected }) => {
		expect(computePluginJobRetryDelay({ attempts, backoffType, backoffDelayMs: delay })).toBe(expected);
	});
});

describe("assertCronExpression", () => {
	test.each([
		{ label: "hour 24 is out of range", expr: "0 24 * * *" },
		{ label: "day 0 is out of range", expr: "0 0 0 * *" },
		{ label: "day 32 is out of range", expr: "0 0 32 * *" },
		{ label: "month 0 is out of range", expr: "0 0 * 0 *" },
		{ label: "month 13 is out of range", expr: "0 0 * 13 *" },
		{ label: "day-of-week 7 is out of range", expr: "0 0 * * 7" },
		{ label: "more than five fields", expr: "* * * * * *" },
		{ label: "fewer than five fields", expr: "* * * *" },
		{ label: "a non-numeric step", expr: "*/abc * * * *" },
		{ label: "a zero step", expr: "*/0 * * * *" },
	])("rejects an expression with $label", ({ expr }) => {
		expect(() => assertCronExpression(expr)).toThrow(expect.objectContaining({ category: "validation", code: "worker.cron_invalid" }));
	});

	test("reports the rejected expression in the validation error params", () => {
		expect(() => assertCronExpression("0 24 * * *")).toThrow(
			expect.objectContaining({ category: "validation", code: "worker.cron_invalid", params: { expression: "0 24 * * *" } }),
		);
	});

	test("rejects a cron field with more than one step separator", () => {
		expect(() => assertCronExpression("*/2/3 * * * *")).toThrow(
			expect.objectContaining({ category: "validation", code: "worker.cron_invalid" }),
		);
	});

	test("rejects a cron field with more than two range endpoints", () => {
		expect(() => assertCronExpression("1-2-3 * * * *")).toThrow(
			expect.objectContaining({ category: "validation", code: "worker.cron_invalid" }),
		);
	});

	// Server and SDK must agree field for field: the expected verdicts are the
	// cron ranges themselves (minute 0-59, hour 0-23, day 1-31, month 1-12, weekday 0-6).
	test.each([
		{ expr: "* * * * *", valid: true },
		{ expr: "0 3 * * 5", valid: true },
		{ expr: "*/15 1-10/2 1,15 1-6 0-6", valid: true },
		{ expr: "59 23 31 12 6", valid: true },
		{ expr: "60 * * * *", valid: false },
		{ expr: "* 24 * * *", valid: false },
		{ expr: "* * 0 * *", valid: false },
		{ expr: "* * * 13 *", valid: false },
		{ expr: "* * * * 7", valid: false },
		{ expr: "5-1 * * * *", valid: false },
		{ expr: "*/0 * * * *", valid: false },
		{ expr: "1,,2 * * * *", valid: false },
		{ expr: "* * * *", valid: false },
	])("agrees with the SDK validator on $expr", ({ expr, valid }) => {
		const refusal = cronRefusal(expr);

		expect(validateCronExpression(expr) === null).toBe(valid);
		expect(refusal === null).toBe(valid);
		expect(refusal?.category ?? null).toBe(valid ? null : "validation");
		expect(refusal?.code ?? null).toBe(valid ? null : "worker.cron_invalid");
		expect(refusal?.params ?? null).toEqual(valid ? null : { expression: expr });
	});
});

describe("stored trigger cleanup", () => {
	// Rows written before the SDK removed the field still carry it as JSON; the
	// stored shape reaches this module typed as the current contract.
	const legacyTrigger = { id: "t1", type: "daily", timeOfDay: "04:30", maxRuntimeMinutes: 30 } as unknown as NonNullable<
		Parameters<typeof normalizeTaskTriggers>[0]
	>[number];

	test("normalizing a stored trigger drops the removed maxRuntimeMinutes field", () => {
		const { triggers } = normalizeTaskTriggers([legacyTrigger], new Set<string>());

		expect(triggers).toEqual([{ id: "t1", type: "daily", timeOfDay: "04:30" }]);
	});

	test("ensuring ids on a stored trigger drops the removed maxRuntimeMinutes field", () => {
		expect(ensureTaskTriggerIds([legacyTrigger])).toEqual([{ id: "t1", type: "daily", timeOfDay: "04:30" }]);
	});

	test("deduplicates stored explicit trigger ids instead of throwing during scheduling", () => {
		const triggers = ensureTaskTriggerIds([
			{ id: "dup", type: "daily", timeOfDay: "03:00" },
			{ id: "dup", type: "startup" },
		]);

		expect(triggers).toEqual([
			{ id: "dup", type: "daily", timeOfDay: "03:00" },
			{ id: "trigger-1", type: "startup" },
		]);
	});
});

describe("normalizeTaskTriggers", () => {
	test("rejects duplicate explicit trigger ids within one list", () => {
		expect(() =>
			normalizeTaskTriggers(
				[
					{ id: "nightly", type: "daily", timeOfDay: "03:00" },
					{ id: "nightly", type: "startup" },
				],
				new Set<string>(),
			),
		).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "validation.invalid_request",
				params: { triggerId: "nightly" },
			}),
		);
	});

	test("rejects an explicit trigger id already owned by another registration", () => {
		const usedIds = new Set(["nightly"]);

		expect(() => normalizeTaskTriggers([{ id: "nightly", type: "startup" }], usedIds)).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "validation.invalid_request",
				params: { triggerId: "nightly" },
			}),
		);
		expect(usedIds).toEqual(new Set(["nightly"]));
	});

	test("forwards declared explicit ids once while assigning missing ones", () => {
		const usedIds = new Set<string>();
		const normalized = normalizeTaskTriggers([{ id: "nightly", type: "daily", timeOfDay: "03:00" }, { type: "startup" }], usedIds);

		expect(normalized.ids).toEqual(["nightly", "trigger-1"]);
		expect(usedIds).toEqual(new Set(["nightly", "trigger-1"]));
	});
});

const triggers = (type: string, extra: Record<string, unknown>) => [
	{ id: "t", type, ...extra } as unknown as Parameters<typeof computeNextRunAt>[0][number],
];

describe("computeNextRunAt", () => {
	test("advances interval triggers to the next wall-clock multiple", () => {
		// 60-min interval: any time inside 03:00-03:59 → next fire at 04:00.
		const from = new Date(2026, 8, 15, 3, 17);
		const next = computeNextRunAt(triggers("interval", { intervalMinutes: 60 }), undefined, from);
		expect(next?.getHours()).toBe(4);
		expect(next?.getMinutes()).toBe(0);
		expect(next?.getTime()).toBeGreaterThan(from.getTime());
	});

	test("returns the next daily occurrence, tomorrow when today already passed", () => {
		const from = new Date(2026, 8, 15, 14, 0);
		const next = computeNextRunAt(triggers("daily", { timeOfDay: "03:30" }), undefined, from);
		expect(next?.getDate()).toBe(16);
		expect(next?.getHours()).toBe(3);
		expect(next?.getMinutes()).toBe(30);
	});

	test("daily fires later today when the time is still ahead", () => {
		const from = new Date(2026, 8, 15, 1, 0);
		const next = computeNextRunAt(triggers("daily", { timeOfDay: "03:30" }), undefined, from);
		expect(next?.getDate()).toBe(15);
		expect(next?.getHours()).toBe(3);
	});

	test("finds the next matching weekday for weekly triggers", () => {
		// 2026-09-15 is a Tuesday; next Wednesday 09:00 is 2026-09-16.
		const from = new Date(2026, 8, 15, 12, 0);
		const next = computeNextRunAt(triggers("weekly", { timeOfDay: "09:00", dayOfWeek: 3 }), undefined, from);
		expect(next?.getDay()).toBe(3);
		expect(next?.getDate()).toBe(16);
		expect(next?.getHours()).toBe(9);
	});

	test("picks the earliest across triggers, cron included", () => {
		const from = new Date(2026, 8, 15, 3, 17);
		const next = computeNextRunAt(
			[...triggers("daily", { timeOfDay: "23:00" }), ...triggers("interval", { intervalMinutes: 60 })],
			"17 4 * * *",
			from,
		);
		// The interval candidate lands exactly on 04:00, beating the 04:17 cron.
		expect(next?.getHours()).toBe(4);
		expect(next?.getMinutes()).toBe(0);
	});

	test("returns null when no schedulable trigger exists", () => {
		expect(computeNextRunAt(triggers("startup", {}), undefined, new Date())).toBeNull();
		expect(computeNextRunAt([], undefined, new Date())).toBeNull();
	});

	test("never arms a daily or weekly trigger with a non-existent time", () => {
		const from = new Date(2026, 8, 15, 12, 0);

		expect(computeNextRunAt(triggers("daily", { timeOfDay: "24:00" }), undefined, from)).toBeNull();
		expect(computeNextRunAt(triggers("weekly", { timeOfDay: "12:60", dayOfWeek: 3 }), undefined, from)).toBeNull();
	});
});

describe("computeNextRunAt cron matching", () => {
	// Cron fields: a listed or stepped minute is the next fire time; the step's end and off-step minutes are skipped.
	test.each([
		{ label: "a weekday at a fixed time", from: new Date(2026, 6, 23, 12, 0), expr: "0 3 * * 5", next: new Date(2026, 6, 24, 3, 0) },
		{ label: "a quarter-hour step", from: new Date(2026, 6, 24, 3, 7), expr: "*/15 * * * *", next: new Date(2026, 6, 24, 3, 15) },
		{
			label: "the next minute of a stepped range",
			from: new Date(2026, 0, 1, 0, 4),
			expr: "1-10/2 * * * *",
			next: new Date(2026, 0, 1, 0, 5),
		},
		{
			label: "the next hour when a stepped range has passed its end",
			from: new Date(2026, 0, 1, 0, 9),
			expr: "1-10/2 * * * *",
			next: new Date(2026, 0, 1, 1, 1),
		},
		{
			label: "the last minute of the year",
			from: new Date(2026, 11, 30, 0, 0),
			expr: "59 23 31 12 *",
			next: new Date(2026, 11, 31, 23, 59),
		},
		// "0 0 1 * 1" = the 1st of the month OR Mondays, because both day fields are restricted.
		{
			label: "the Monday that comes before the 1st",
			from: new Date(2026, 8, 2, 0, 0),
			expr: "0 0 1 * 1",
			next: new Date(2026, 8, 7, 0, 0),
		},
		{
			label: "the 1st that comes before the next Monday",
			from: new Date(2026, 7, 31, 0, 0),
			expr: "0 0 1 * 1",
			next: new Date(2026, 8, 1, 0, 0),
		},
		{ label: "Sunday for day-of-week 0", from: new Date(2026, 6, 25, 0, 0), expr: "0 0 * * 0", next: new Date(2026, 6, 26, 0, 0) },
		{ label: "Saturday for day-of-week 6", from: new Date(2026, 6, 24, 0, 0), expr: "0 0 * * 6", next: new Date(2026, 6, 25, 0, 0) },
	])("fires on $label", ({ from, expr, next }) => {
		expect(computeNextRunAt([], expr, from)).toEqual(next);
	});

	test("rejects a malformed cron expression with the validation code", () => {
		expect(() => computeNextRunAt([], "0 3 * *", new Date())).toThrow(
			expect.objectContaining({ category: "validation", code: "worker.cron_invalid" }),
		);
	});

	test("accepts a cron with a step of one and fires at the next minute", () => {
		const from = new Date(2026, 8, 15, 4, 17);

		expect(computeNextRunAt([], "*/1 4 * * *", from)).toEqual(new Date(2026, 8, 15, 4, 18));
	});

	// The derived valid-value sets are cached beside the expression; each case below
	// fails if one field's set is derived from the wrong field or the wrong range.
	test("prefers a cron candidate that fires before every trigger candidate", () => {
		const from = new Date(2026, 8, 15, 3, 0);
		const next = computeNextRunAt(triggers("interval", { intervalMinutes: 60 }), "30 3 * * *", from);

		expect(next).toEqual(new Date(2026, 8, 15, 3, 30));
	});

	test("picks the first stepped minute of the next hour inside an hour range", () => {
		const from = new Date(2026, 8, 15, 2, 59);

		expect(computeNextRunAt([], "*/7 2-4 * * *", from)).toEqual(new Date(2026, 8, 15, 3, 0));
	});

	test("restricted day-of-month matches only its own days", () => {
		const from = new Date(2026, 0, 30, 23, 0);

		expect(computeNextRunAt([], "0 0 31 * *", from)).toEqual(new Date(2026, 0, 31, 0, 0));
	});

	test("a month field restricts the day scan", () => {
		const from = new Date(2026, 4, 31, 0, 0);

		expect(computeNextRunAt([], "0 0 1 6 *", from)).toEqual(new Date(2026, 5, 1, 0, 0));
	});

	test("keeps the derived values of two expressions apart", () => {
		const from = new Date(2026, 8, 15, 3, 0);
		const first = computeNextRunAt([], "0 4 * * *", from);
		const second = computeNextRunAt([], "0 5 * * *", from);

		expect(first).toEqual(new Date(2026, 8, 15, 4, 0));
		expect(second).toEqual(new Date(2026, 8, 15, 5, 0));
		expect(computeNextRunAt([], "0 4 * * *", from)).toEqual(first);
	});
});
