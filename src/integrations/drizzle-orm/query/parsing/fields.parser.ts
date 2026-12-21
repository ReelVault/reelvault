import type { FieldsConfig, SelectFields } from "@reelvault/sdk/common";

import { serverConstants } from "@/config/server/server.constants";
import { trimAndFilter, unique } from "@/utils/array/array.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { isRecord } from "@/utils/types/type.utils";

const FORBIDDEN_FIELD_SEGMENTS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Bounded memo of parsed configs by their raw fields string: clients send the
 * same projection on every request, so a repeat is a map lookup instead of a
 * re-parse. The bound clears the whole map rather than growing with caller
 * strings; only successful parses are stored, so a refused string stays
 * refused (and re-throws) on every call. A hit returns the stored config
 * itself when its `__original` still equals the requested string (the key it
 * was stored under), which is what the miss path hands out too; configs are
 * only read downstream. Only an entry whose `__original` was mutated by a
 * caller falls back to a fresh wrapper, so the caller still sees the string
 * it asked for while fields/relations/mask stay shared.
 */
const PARSED_FIELDS_CACHE_LIMIT = 128;
const parsedFieldsCache = new Map<string, ParsedFieldsConfig>();

interface FieldNode {
	[key: string]: FieldNode | true;
}

/**
 * Fields config enriched by `parseFields` with a prebuilt selection mask
 * and field set so hot paths skip re-parsing the field list.
 */
export interface ParsedFieldsConfig<F extends string = string> extends FieldsConfig<F> {
	_mask?: FieldNode;
	_fieldSet?: Set<string>;
}

export function parseFields<F extends string>({ fields: fieldsString }: { fields?: F | undefined }): ParsedFieldsConfig<F> {
	if (!fieldsString) {
		return { fields: [], relations: {}, __original: fieldsString };
	}

	if (fieldsString.length > serverConstants.database.fields.maxLength) {
		throw new DomainError("validation", `Fields query must not exceed ${serverConstants.database.fields.maxLength} characters`, {
			code: "validation.fields_too_long",
			params: { max: serverConstants.database.fields.maxLength },
		});
	}

	// The length check runs before the lookup, so an over-long string never
	// pays a hash of its full body; cached entries are all within the limit.
	const cached = parsedFieldsCache.get(fieldsString);
	if (cached) {
		// The key is the entry's own `__original`, so an equal entry is exactly the caller's
		// literal; the map erased that type and the predicate re-claims it.
		if (!isCachedFor(cached, fieldsString)) return { ...cached, __original: fieldsString };

		return cached;
	}

	const fields = unique(trimAndFilter(fieldsString.split(",")));

	if (fields.length > serverConstants.database.fields.maxFields) {
		throw new DomainError("validation", `Fields query must not contain more than ${serverConstants.database.fields.maxFields} fields`, {
			code: "validation.fields_too_many",
			params: { max: serverConstants.database.fields.maxFields },
		});
	}

	// Split once per field: the parts drive the depth check, the reserved-name
	// check, the relations below and the selection mask.
	const partsList = fields.map((field) => field.split("."));

	if (partsList.some((parts) => parts.length > serverConstants.database.fields.maxDepth)) {
		throw new DomainError("validation", `Fields query must not be nested deeper than ${serverConstants.database.fields.maxDepth} levels`, {
			code: "validation.fields_too_deep",
			params: { max: serverConstants.database.fields.maxDepth },
		});
	}

	// A path segment that names an Object.prototype slot would write into the shared prototype
	// while the mask is built, so such a field is refused before anything is built.
	// The depth check above runs to completion first, so a list holding both a
	// too-deep field and a reserved segment always answers too-deep.
	if (partsList.some((parts) => parts.some((part) => FORBIDDEN_FIELD_SEGMENTS.has(part)))) {
		throw new DomainError("validation", "Fields query contains a reserved name", { code: "validation.fields_invalid" });
	}

	const relations: Record<string, string[]> = {};
	const fieldSet = buildFieldSet(fields);
	for (const parts of partsList) {
		if (parts.length === 1) continue;

		const parent = parts[0] ?? "";
		const child = parts.slice(1).join(".");
		relations[parent] ??= [];
		relations[parent].push(child);
	}

	const mask = buildFieldMask(partsList);
	const parsed: ParsedFieldsConfig<F> = { fields, relations, __original: fieldsString, _mask: mask, _fieldSet: fieldSet };

	if (parsedFieldsCache.size >= PARSED_FIELDS_CACHE_LIMIT) parsedFieldsCache.clear();
	parsedFieldsCache.set(fieldsString, parsed);

	return parsed;
}

/**
 * The cache key is the entry's own `__original`, so an equal entry carries
 * exactly the caller's literal string; the map erased that type and this
 * predicate re-claims it at the single boundary (the SDK re-claims joined
 * field paths the same way in `assertJoinedPaths`).
 */
function isCachedFor<F extends string>(cached: ParsedFieldsConfig, fieldsString: F): cached is ParsedFieldsConfig<F> {
	return cached.__original === fieldsString;
}

/** Selected fields plus a `parent.*` marker for every nested field (used by `includesField`). */
function buildFieldSet(fields: readonly string[]): Set<string> {
	const fieldSet = new Set(fields);
	for (const field of fields) {
		const dotIndex = field.indexOf(".");
		if (dotIndex !== -1) {
			fieldSet.add(`${field.slice(0, dotIndex)}.*`);
		}
	}

	return fieldSet;
}

/**
 * Applies a field selection to a data object.
 */
export function applyFields<T extends object>(data: T): T;
export function applyFields<T extends object, F extends string>(data: T, config: ParsedFieldsConfig<F> | undefined): SelectFields<T, F>;

export function applyFields(data: object, config?: ParsedFieldsConfig): unknown {
	// No fields defined — return the original (SDK default behaviour)
	if (!config?.fields || config.fields.length === 0) return data;

	// A maskless config (an offset page gains `id` after parsing) memoises
	// its mask back so later rows on the same page reuse it. Parsed
	// wrappers are per-call and parsed configs always carry a mask, so
	// this write never reaches the shared cache entry.
	let mask = config._mask;
	if (!mask) {
		mask = buildFieldMask(config.fields.map((field) => field.split(".")));
		config._mask = mask;
	}

	return pickData(data, mask);
}

/**
 * Projects a row that lacks keys the selection does not ask for. The caller
 * guarantees every absent key is excluded by `config` (checked with
 * `includesField`): `pickData` skips absent keys, so the output is identical
 * to projecting a spread-built full row without paying for the spread.
 */
export function applyFieldsToPartialRow<T extends object, F extends string>(
	data: Partial<T>,
	config: ParsedFieldsConfig<F> | undefined,
): SelectFields<T, F>;
export function applyFieldsToPartialRow(data: object, config?: ParsedFieldsConfig): unknown {
	return applyFields(data, config);
}

export function includesField<F extends string>(config: ParsedFieldsConfig<F> | undefined, field: string): boolean {
	if (!config?.fields.length) return true;

	// Same memo as applyFields: a setless config keeps the set built here.
	let fieldSet = config._fieldSet;
	if (!(fieldSet instanceof Set)) {
		fieldSet = buildFieldSet(config.fields);
		config._fieldSet = fieldSet;
	}

	return fieldSet.has(field) || fieldSet.has(`${field}.*`);
}

/** Nested mask of the requested paths: a requested leaf maps to `true`, a parent path to its children. */
function buildFieldMask(partsList: ReadonlyArray<readonly string[]>): FieldNode {
	const root: FieldNode = {};

	for (const parts of partsList) {
		let current = root;

		for (let i = 0; i < parts.length; i++) {
			const part = parts[i];
			const isLast = i === parts.length - 1;

			if (!part) continue;

			if (isLast) {
				current[part] = true;
			} else {
				if (!current[part] || current[part] === true) {
					current[part] = {};
				}

				current = current[part];
			}
		}
	}

	return root;
}

/**
 * Recursively copies data based on the mask.
 */
function pickData(source: unknown, mask: FieldNode | true): unknown {
	if (mask === true) return source;

	if (source === null || source === undefined) return source;

	if (Array.isArray(source)) {
		return source.map((item) => pickData(item, mask));
	}

	if (isRecord(source) && !(source instanceof Date)) {
		const result: Record<string, unknown> = {};

		// Iterate only over the mask's keys — this guarantees
		// no excess data is pulled from the source
		for (const key of Object.keys(mask)) {
			const maskValue = mask[key];
			const sourceValue = source[key];

			// Copy the value only if it exists in the source object
			if (sourceValue !== undefined && maskValue) {
				result[key] = pickData(sourceValue, maskValue);
			}
		}

		return result;
	}

	return source;
}
