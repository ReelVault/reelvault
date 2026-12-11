import type { FieldsConfig, SelectFields } from "@reelvault/sdk/common";
import { serverConstants } from "@/config/server/server.constants";
import { trimAndFilter, unique } from "@/utils/array/array.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { isRecord } from "@/utils/types/type.utils";

const FORBIDDEN_FIELD_SEGMENTS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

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

	const fields = unique(trimAndFilter(fieldsString.split(",")));

	if (fields.length > serverConstants.database.fields.maxFields) {
		throw new DomainError("validation", `Fields query must not contain more than ${serverConstants.database.fields.maxFields} fields`, {
			code: "validation.fields_too_many",
			params: { max: serverConstants.database.fields.maxFields },
		});
	}

	if (fields.some((field) => field.split(".").length > serverConstants.database.fields.maxDepth)) {
		throw new DomainError("validation", `Fields query must not be nested deeper than ${serverConstants.database.fields.maxDepth} levels`, {
			code: "validation.fields_too_deep",
			params: { max: serverConstants.database.fields.maxDepth },
		});
	}

	// A path segment that names an Object.prototype slot would write into the shared prototype
	// while the mask is built, so such a field is refused before anything is built.
	if (fields.some((field) => field.split(".").some((part) => FORBIDDEN_FIELD_SEGMENTS.has(part)))) {
		throw new DomainError("validation", "Fields query contains a reserved name", { code: "validation.fields_invalid" });
	}

	const relations: Record<string, string[]> = {};
	const fieldSet = buildFieldSet(fields);
	for (const field of fields) {
		const dotIndex = field.indexOf(".");
		if (dotIndex !== -1) {
			const parent = field.slice(0, dotIndex);
			const child = field.slice(dotIndex + 1);
			relations[parent] ??= [];
			relations[parent].push(child);
		}
	}

	const mask = buildFieldMask(fields);

	return { fields, relations, __original: fieldsString, _mask: mask, _fieldSet: fieldSet };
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

	const mask = config._mask ?? buildFieldMask(config.fields);

	return pickData(data, mask);
}

export function includesField<F extends string>(config: ParsedFieldsConfig<F> | undefined, field: string): boolean {
	if (!config?.fields.length) return true;

	const fieldSet = config._fieldSet instanceof Set ? config._fieldSet : buildFieldSet(config.fields);

	return fieldSet.has(field) || fieldSet.has(`${field}.*`);
}

/** Nested mask of the requested paths: a requested leaf maps to `true`, a parent path to its children. */
function buildFieldMask(fields: string[]): FieldNode {
	const root: FieldNode = {};

	for (const field of fields) {
		let current = root;
		const parts = field.split(".");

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
