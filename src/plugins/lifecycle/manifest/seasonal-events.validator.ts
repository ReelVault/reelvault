import { PLUGIN_DECORATION_ANCHORS, PLUGIN_DECORATION_PLACEMENTS, type PluginSeasonalEvent } from "@reelvault/sdk/plugin";

import { isRecord } from "@/utils/types/type.utils";

import { assertLocalizedText, assertRelativeString, assertUiId, validationError } from "./manifest-fields.validator";

const ANCHORS: ReadonlySet<string> = new Set(PLUGIN_DECORATION_ANCHORS);
const PLACEMENTS: ReadonlySet<string> = new Set(PLUGIN_DECORATION_PLACEMENTS);

/** Images only: a decoration is drawn, never executed or navigated to. */
const ASSET_PATTERN = /^\.\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.(?:svg|png|webp)$/;
const MONTH_DAY_PATTERN = /^(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;

/** Caps that keep a decoration an ornament and the particle layer cheap. */
const MAX_EDGE = 2000;
const MAX_PARTICLES = 80;
const MAX_PARTICLE_SIZE = 64;
const MAX_DECORATIONS = 32;

function fieldError(field: string): Error {
	return validationError("plugin.ui.field_invalid", `Plugin ui.json ${field} is invalid`, { field });
}

function assertNumber(value: unknown, min: number, max: number, field: string): void {
	if (typeof value !== "number" || !(value >= min && value <= max)) throw fieldError(field);
}

function assertMatch(value: unknown, pattern: RegExp, field: string): void {
	if (typeof value !== "string" || !pattern.test(value)) throw fieldError(field);
}

function validateDecoration(value: unknown, field: string): void {
	if (!isRecord(value)) throw fieldError(field);

	if (value.setting !== undefined) assertUiId(value.setting, `${field}.setting`);

	assertMatch(value.asset, ASSET_PATTERN, `${field}.asset`);
	if (typeof value.anchor !== "string" || !ANCHORS.has(value.anchor)) throw fieldError(`${field}.anchor`);

	if (value.kind === "particles") {
		if (value.anchor !== "page") throw fieldError(`${field}.anchor`);

		assertNumber(value.count, 1, MAX_PARTICLES, `${field}.count`);
		assertNumber(value.size, 1, MAX_PARTICLE_SIZE, `${field}.size`);

		return;
	}

	if (value.kind !== "image") throw fieldError(`${field}.kind`);

	if (typeof value.placement !== "string" || !PLACEMENTS.has(value.placement)) throw fieldError(`${field}.placement`);

	assertNumber(value.width, 1, MAX_EDGE, `${field}.width`);
	assertNumber(value.height, 1, MAX_EDGE, `${field}.height`);
	for (const key of ["offsetX", "offsetY"] as const) {
		if (value[key] !== undefined) assertNumber(value[key], -MAX_EDGE, MAX_EDGE, `${field}.${key}`);
	}

	if (value.repeat !== undefined && typeof value.repeat !== "boolean") throw fieldError(`${field}.repeat`);
}

export function validateSeasonalEvent(value: unknown, field: string): asserts value is PluginSeasonalEvent {
	if (!isRecord(value)) throw fieldError(field);

	assertUiId(value.id, `${field}.id`);
	assertLocalizedText(value.name, `${field}.name`);
	assertMatch(value.from, MONTH_DAY_PATTERN, `${field}.from`);
	assertMatch(value.to, MONTH_DAY_PATTERN, `${field}.to`);

	const decorations = value.decorations;
	if (!Array.isArray(decorations) || decorations.length > MAX_DECORATIONS) throw fieldError(`${field}.decorations`);

	for (const [index, decoration] of decorations.entries()) validateDecoration(decoration, `${field}.decorations[${index}]`);
}

export function assertUniqueEventIds(events: readonly PluginSeasonalEvent[]): void {
	const ids = new Set<string>();
	for (const { id } of events) {
		if (ids.has(id))
			throw validationError("plugin.ui.duplicate_id", `Plugin ui.json has duplicate seasonal event id '${id}'`, {
				field: "seasonalEvents",
				id,
			});

		ids.add(id);
	}
}

/** The manifest's own event fields; the files themselves are validated once they are read. */
export function validateSeasonalEventFields(events: unknown, files: unknown, overrideField: unknown): void {
	if (events !== undefined) {
		if (!Array.isArray(events)) throw fieldError("ui.seasonalEvents");

		const validated: PluginSeasonalEvent[] = [];
		for (const [index, event] of events.entries()) {
			validateSeasonalEvent(event, `ui.seasonalEvents[${index}]`);
			validated.push(event);
		}

		assertUniqueEventIds(validated);
	}

	if (files !== undefined) {
		if (!Array.isArray(files)) throw fieldError("ui.seasonalEventFiles");

		for (const file of files) assertRelativeString(file, "ui.seasonalEventFiles[]");
	}

	if (overrideField !== undefined) assertUiId(overrideField, "ui.seasonalEventOverrideField");
}
