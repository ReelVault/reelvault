import type { TaskTrigger } from "@reelvault/sdk/common";
import { validateCronExpression } from "@reelvault/sdk/plugin";

import { MINUTE } from "@/config/server/server.constants";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { DomainError } from "@/utils/errors/domain.errors";

type CompiledCronField = (value: number) => boolean;
/** Cron expressions come from worker definitions and persisted triggers — bound the compiled cache. */
const cronCache = new MemoryCache<CompiledCron>({ ttlMs: -1, maxSize: 256, name: "cron" });
const cronFieldSeparator = /\s+/;
/** Field ranges the compiled matcher falls back to; validation itself lives in the SDK. */
const CRON_RANGES: ReadonlyArray<[number, number]> = [
	[0, 59],
	[0, 23],
	[1, 31],
	[1, 12],
	[0, 6],
];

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

/**
 * Everything `nextCronMatch` reads from one expression, derived once at compile
 * time: the per-field valid values (ascending minutes/hours, membership sets for
 * the day-level fields) instead of re-deriving them on every tick.
 */
interface CompiledCron {
	readonly validMinutes: readonly number[];
	readonly validHours: readonly number[];
	readonly validDays: ReadonlySet<number>;
	readonly validMonths: ReadonlySet<number>;
	readonly validWeekdays: ReadonlySet<number>;
}

/** The compiled matcher for one cron field; a missing field or range falls back to the full range. */
function compiledCronField(fields: readonly string[], index: number): CompiledCronField {
	const range = CRON_RANGES[index];

	return compileCronField(fields[index] ?? "", range?.[0] ?? 0, range?.[1] ?? 59);
}

function sortedValidValues(field: CompiledCronField, min: number, max: number): number[] {
	return [...extractValidValues(field, min, max)].toSorted((a, b) => a - b);
}

function compileCron(expression: string): CompiledCron {
	const cached = cronCache.get(expression);
	if (cached !== null) return cached;

	assertCronExpression(expression);
	const fields = expression.trim().split(cronFieldSeparator);
	const compiled: CompiledCron = {
		validMinutes: sortedValidValues(compiledCronField(fields, 0), 0, 59),
		validHours: sortedValidValues(compiledCronField(fields, 1), 0, 23),
		validDays: extractValidValues(compiledCronField(fields, 2), 1, 31),
		validMonths: extractValidValues(compiledCronField(fields, 3), 1, 12),
		validWeekdays: extractValidValues(compiledCronField(fields, 4), 0, 6),
	};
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
	const message = validateCronExpression(expression);
	if (message) throw new DomainError("validation", message, { code: "worker.cron_invalid", params: { expression } });
}

/**
 * Next fire time STRICTLY AFTER `from` for the given triggers plus an optional
 * definition-level cron, or null when nothing can ever fire. Interval triggers
 * stay wall-clock aligned (epoch-minute multiples).
 */
export function computeNextRunAt(triggers: TaskTrigger[], cron: string | undefined, from: Date): Date | null {
	let earliest: number | null = null;
	for (const trigger of triggers) {
		const candidate = nextTriggerCandidate(trigger, from);
		if (candidate && (earliest === null || candidate.getTime() < earliest)) earliest = candidate.getTime();
	}
	const cronMatch = cron ? nextCronMatch(from, cron) : null;
	if (cronMatch && (earliest === null || cronMatch.getTime() < earliest)) earliest = cronMatch.getTime();

	return earliest === null ? null : new Date(earliest);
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
	const { validMinutes, validHours, validDays, validMonths, validWeekdays } = compileCron(cron);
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

/** A stored trigger written before the SDK removed `maxRuntimeMinutes` still carries it as JSON; the current contract has no such field, so it never round-trips. */
function withoutRemovedFields(trigger: TaskTrigger): TaskTrigger {
	if (!Object.hasOwn(trigger, "maxRuntimeMinutes")) return trigger;

	const copy = { ...trigger };
	Reflect.deleteProperty(copy, "maxRuntimeMinutes");

	return copy;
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
		if (trigger.id !== undefined && trigger.id.length > 0) {
			if (explicitIds.has(trigger.id) || usedIds.has(trigger.id)) {
				throw new DomainError("validation", `Task trigger id '${trigger.id}' is registered more than once`, {
					code: "validation.invalid_request",
					params: { triggerId: trigger.id },
				});
			}
			explicitIds.add(trigger.id);
		}
	}

	let counter = 0;
	const normalized: TaskTrigger[] = [];
	const ids: string[] = [];
	for (const rawTrigger of source) {
		const trigger = withoutRemovedFields(rawTrigger);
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
	if (triggers === undefined) return undefined;
	const seen = new Set<string>();
	let needsNormalization = false;
	const sanitized: TaskTrigger[] = [];
	for (const trigger of triggers) {
		const id = trigger.id;
		if (id !== undefined && id.length > 0) {
			if (seen.has(id)) {
				needsNormalization = true;
				const { id: _duplicateId, ...withoutId } = trigger;
				sanitized.push(withoutId);
				continue;
			}
			seen.add(id);
		} else {
			needsNormalization = true;
		}
		if (Object.hasOwn(trigger, "maxRuntimeMinutes")) needsNormalization = true;
		sanitized.push(trigger);
	}
	if (!needsNormalization) return triggers;

	return normalizeTaskTriggers(sanitized, new Set<string>()).triggers;
}
