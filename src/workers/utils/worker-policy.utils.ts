import type { TaskTrigger } from "@reelvault/sdk/common";
import type { BackoffType } from "@reelvault/sdk/plugin";
import { DAY, MINUTE } from "@/config/server/server.constants";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { DomainError } from "@/utils/errors/domain.errors";

/** A runaway attempt counter must not overflow `Date` or schedule a retry years out. */
const MAX_RETRY_DELAY_MS = DAY;

export function getRetryDelay({
	attempts,
	backoffType,
	backoffDelayMs,
}: {
	attempts: number;
	backoffType: BackoffType;
	backoffDelayMs: number;
}): number {
	if (backoffType === "fixed") return Math.min(backoffDelayMs, MAX_RETRY_DELAY_MS);

	return Math.min(backoffDelayMs * 2 ** Math.max(0, attempts - 1), MAX_RETRY_DELAY_MS);
}

type CompiledCronField = (value: number) => boolean;
/** Cron expressions come from worker definitions and persisted triggers — bound the compiled cache. */
const cronCache = new MemoryCache<CompiledCron>({ ttlMs: -1, maxSize: 256, name: "cron" });
const cronFieldSeparator = /\s+/;
const cronStepPattern = /^\d+$/;
const CRON_RANGES: ReadonlyArray<[number, number]> = [
	[0, 59],
	[0, 23],
	[1, 31],
	[1, 12],
	[0, 6],
];

function invalidCronExpression(expression: string): DomainError {
	return new DomainError("validation", `Invalid cron expression: ${expression}`, { code: "worker.cron_invalid", params: { expression } });
}

function compileCronField(field: string, min: number, max: number): CompiledCronField {
	const parts = field.split(",").map((part) => {
		const [rangePart, stepPart] = part.split("/");
		const step = stepPart ? Number(stepPart) : 1;
		const range = rangePart === "*" || !rangePart ? [min, max] : rangePart.split("-").map(Number);
		const start = range[0] ?? min;
		const end = range[1] ?? start;

		return { start, end, step };
	});

	return (value: number) => parts.some(({ start, end, step }) => value >= start && value <= end && (value - start) % step === 0);
}

type CompiledCron = [CompiledCronField, CompiledCronField, CompiledCronField, CompiledCronField, CompiledCronField];

/** The compiled matcher for one cron field; a missing field or range falls back to the full range. */
function compiledCronField(fields: readonly string[], index: number): CompiledCronField {
	const range = CRON_RANGES[index];

	return compileCronField(fields[index] ?? "", range?.[0] ?? 0, range?.[1] ?? 59);
}

function compileCron(expression: string): CompiledCron {
	const cached = cronCache.get(expression);
	if (cached !== null) return cached;

	assertCronExpression(expression);
	const fields = expression.trim().split(cronFieldSeparator);
	const compiled: CompiledCron = [
		compiledCronField(fields, 0),
		compiledCronField(fields, 1),
		compiledCronField(fields, 2),
		compiledCronField(fields, 3),
		compiledCronField(fields, 4),
	];
	cronCache.set(expression, compiled);

	return compiled;
}

/**
 * Standard cron day semantics: when BOTH day-of-month and day-of-week are
 * restricted (not `*`), a day matches if EITHER does; otherwise both must match.
 */
function cronDayMatches(rawFields: string[], domMatch: boolean, dowMatch: boolean): boolean {
	const dayRestricted = !(rawFields[2] ?? "*").trim().startsWith("*");
	const weekdayRestricted = !(rawFields[4] ?? "*").trim().startsWith("*");
	if (dayRestricted && weekdayRestricted) return domMatch || dowMatch;

	return domMatch && dowMatch;
}

export function assertCronExpression(expression: string): void {
	const fields = expression.trim().split(cronFieldSeparator);
	if (fields.length !== 5) throw invalidCronExpression(expression);

	for (const [index, field] of fields.entries()) {
		const range = CRON_RANGES[index];
		if (!range) throw invalidCronExpression(expression);

		assertCronField(field, range[0], range[1], expression);
	}
}

function assertCronField(field: string, min: number, max: number, expression: string): void {
	for (const part of field.split(",")) {
		const [rangePart, stepPart, extraPart] = part.split("/");
		if (!rangePart || extraPart) throw invalidCronExpression(expression);

		if (stepPart && (!cronStepPattern.test(stepPart) || Number(stepPart) < 1)) throw invalidCronExpression(expression);

		if (rangePart === "*") continue;

		const range = rangePart.split("-");
		if (range.length > 2 || !range.every((value) => cronStepPattern.test(value))) {
			throw invalidCronExpression(expression);
		}

		const start = Number(range[0]);
		const end = Number(range[1] ?? range[0]);
		if (start < min || end > max || start > end) throw invalidCronExpression(expression);
	}
}

/**
 * Next fire time STRICTLY AFTER `from` for the given triggers plus an optional
 * definition-level cron, or null when nothing can ever fire. Interval triggers
 * stay wall-clock aligned (epoch-minute multiples).
 */
export function computeNextRunAt(triggers: TaskTrigger[], cron: string | undefined, from: Date): Date | null {
	const candidates = triggers.map((trigger) => nextTriggerCandidate(trigger, from)).filter((candidate) => candidate !== null);
	const cronMatch = cron ? nextCronMatch(from, cron) : null;
	if (cronMatch) candidates.push(cronMatch);

	if (candidates.length === 0) return null;

	return new Date(Math.min(...candidates.map((candidate) => candidate.getTime())));
}

function nextTriggerCandidate(trigger: TaskTrigger, from: Date): Date | null {
	switch (trigger.type) {
		case "interval": {
			if (!trigger.intervalMinutes || trigger.intervalMinutes <= 0) return null;

			// Next epoch-minute multiple of the interval, strictly after `from` —
			// keeps the wall-clock alignment the old minute-matcher used.
			const fromMinute = Math.floor(from.getTime() / MINUTE);
			const nextMultiple = (Math.floor(fromMinute / trigger.intervalMinutes) + 1) * trigger.intervalMinutes;

			return new Date(nextMultiple * MINUTE);
		}
		case "daily": {
			const parsed = parseTimeOfDay(trigger.timeOfDay);
			if (!parsed) return null;

			const { hours, minutes } = parsed;
			const candidate = new Date(from);
			candidate.setHours(hours, minutes, 0, 0);
			if (candidate.getTime() <= from.getTime()) candidate.setDate(candidate.getDate() + 1);

			return candidate;
		}
		case "weekly": {
			if (trigger.dayOfWeek === undefined) return null;

			const parsed = parseTimeOfDay(trigger.timeOfDay);
			if (!parsed) return null;

			const { hours, minutes } = parsed;
			for (let dayOffset = 0; dayOffset <= 7; dayOffset++) {
				const candidate = new Date(from);
				candidate.setDate(candidate.getDate() + dayOffset);
				candidate.setHours(hours, minutes, 0, 0);
				if (candidate.getTime() > from.getTime() && candidate.getDay() === trigger.dayOfWeek) {
					return candidate;
				}
			}

			return null;
		}
		case "startup":
			return null;
		default:
			return null;
	}
}

function nextCronMatch(from: Date, cron: string): Date | null {
	const rawFields = cron.trim().split(cronFieldSeparator);
	const [minuteField, hourField, dayField, monthField, weekdayField] = compileCron(cron);
	const validMinutes = [...extractValidValues(minuteField, 0, 59)].toSorted((a, b) => a - b);
	const validHours = [...extractValidValues(hourField, 0, 23)].toSorted((a, b) => a - b);
	const validDays = extractValidValues(dayField, 1, 31);
	const validMonths = extractValidValues(monthField, 1, 12);
	const validWeekdays = extractValidValues(weekdayField, 0, 6);
	if (validMinutes.length === 0 || validHours.length === 0) return null;

	// Day-level scan (covers leap years) then the first valid time within the day —
	// avoids the previous 527k minute-by-minute scan for every tick, including
	// expressions that can never match.
	const MAX_LOOKAHEAD_DAYS = 366 * 4 + 1;
	const startOfDay = new Date(from);
	startOfDay.setHours(0, 0, 0, 0);

	for (let dayOffset = 0; dayOffset <= MAX_LOOKAHEAD_DAYS; dayOffset++) {
		const day = new Date(startOfDay);
		day.setDate(day.getDate() + dayOffset);
		const domMatch = validDays.has(day.getDate());
		const dowMatch = validWeekdays.has(day.getDay());
		if (!cronDayMatches(rawFields, domMatch, dowMatch)) continue;

		if (!validMonths.has(day.getMonth() + 1)) continue;

		for (const hours of validHours) {
			for (const minutes of validMinutes) {
				const candidate = new Date(day);
				candidate.setHours(hours, minutes, 0, 0);
				if (candidate.getTime() > from.getTime()) return candidate;
			}
		}
	}

	return null;
}

function extractValidValues(field: CompiledCronField, min: number, max: number): Set<number> {
	const result = new Set<number>();
	for (let i = min; i <= max; i++) {
		if (field(i)) result.add(i);
	}

	return result;
}

const TIME_OF_DAY_PATTERN = /^(\d{2}):(\d{2})$/;

/**
 * Parses a wall-clock `HH:MM` string into its fields, or null when it is not a
 * real time of day. The trigger validator and the scheduler share it, so a
 * value that cannot fire is refused before it is stored or armed.
 */
export function parseTimeOfDay(value: string | undefined): { hours: number; minutes: number } | null {
	const match = value === undefined ? null : TIME_OF_DAY_PATTERN.exec(value);
	if (!match) return null;

	const hours = Number(match[1]);
	const minutes = Number(match[2]);
	if (hours > 23 || minutes > 59) return null;

	return { hours, minutes };
}

export interface NormalizedTaskTriggers {
	triggers: TaskTrigger[];
	ids: string[];
}

/**
 * Gives every trigger a server-owned id in declaration order. Explicit ids
 * are preserved; missing ids become `trigger-N`, skipping ids already in
 * `usedIds` and any explicit id in the same list. `usedIds` is updated with
 * every assigned id so callers can keep ids unique across jobs/tasks.
 */
export function normalizeTaskTriggers(triggers: readonly TaskTrigger[] | undefined, usedIds: Set<string>): NormalizedTaskTriggers {
	const source = triggers ?? [];
	const explicitIds = new Set<string>();
	for (const trigger of source) {
		if (trigger.id !== undefined && trigger.id.length > 0) explicitIds.add(trigger.id);
	}

	let counter = 0;
	const normalized: TaskTrigger[] = [];
	const ids: string[] = [];
	for (const trigger of source) {
		if (trigger.id !== undefined && trigger.id.length > 0) {
			usedIds.add(trigger.id);
			normalized.push(trigger);
			ids.push(trigger.id);
			continue;
		}

		let id: string;
		do {
			counter++;
			id = `trigger-${counter}`;
		} while (usedIds.has(id) || explicitIds.has(id));

		usedIds.add(id);
		normalized.push({ ...trigger, id });
		ids.push(id);
	}

	return { triggers: normalized, ids };
}

/**
 * Keeps definition-owned trigger lists stable when they already carry ids,
 * filling missing ones on read for definitions that predate server-owned ids.
 */
export function ensureTaskTriggerIds(triggers: TaskTrigger[] | undefined): TaskTrigger[] | undefined {
	if (triggers === undefined || triggers.every((trigger) => trigger.id !== undefined && trigger.id.length > 0)) return triggers;

	return normalizeTaskTriggers(triggers, new Set<string>()).triggers;
}
