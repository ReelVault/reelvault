import { splitCommaList, trimAndFilter } from "@/utils/array/array.utils";
import { safeParseJson } from "@/utils/text/json.utils";
import { isFiniteNumber, parseBooleanToken } from "@/utils/types/type.utils";

export interface ValueCodec<T> {
	parse(raw: string): T | null;
	/**
	 * Strict validation of an already-typed value: the same rules `parse`
	 * applies to a stored string, without the string round-trip. Settings and
	 * policy rules share it so a rule cannot accept a value its type rejects.
	 */
	accept: (value: unknown) => T | null;
	serialize(value: T): string;
}

/** The value rules of an enum: only a listed option is accepted. */
function acceptEnum<T extends string>(options: readonly T[], value: unknown): T | null {
	return options.find((option) => option === value) ?? null;
}

/** The value rules of a number: finite and inside the closed bounds. */
function acceptNumber(value: unknown, min: number, max: number): number | null {
	return typeof value === "number" && isFiniteNumber(value) && value >= min && value <= max ? value : null;
}

/** The value rules of a string: non-empty after trimming. */
function acceptString(value: unknown): string | null {
	const trimmed = typeof value === "string" ? value.trim() : "";

	return trimmed.length > 0 ? trimmed : null;
}

/** The value rules of a string array: every item is a string; empty items are dropped. */
function acceptStringArray(value: unknown, validateItem?: (item: string) => boolean): string[] | null {
	if (!Array.isArray(value)) return null;

	const items = value.filter((item): item is string => typeof item === "string");
	if (items.length !== value.length) return null;

	const trimmed = trimAndFilter(items);
	if (validateItem && !trimmed.every((item) => validateItem(item))) return null;

	return trimmed;
}

/**
 * The stored form of a list value: a JSON array. Every settings path (the
 * string-array codec, the settings definitions and the runtime store) writes a
 * list through this helper, so a stored list always has the same encoding.
 */
export function serializeStringArray(value: unknown): string {
	return JSON.stringify(Array.isArray(value) ? value : []);
}

export function createValueCodecs() {
	return {
		string: (): ValueCodec<string> => ({
			parse: (raw) => acceptString(raw),
			accept: acceptString,
			serialize: (value) => value,
		}),
		nullableString: (): ValueCodec<string | null> => ({
			parse: (raw) => acceptString(raw),
			accept: acceptString,
			serialize: (value) => value ?? "",
		}),
		number: (min: number, max: number): ValueCodec<number> => ({
			parse: (raw) => {
				const trimmed = raw.trim();
				if (trimmed === "") return null;

				return acceptNumber(Number(trimmed), min, max);
			},
			accept: (value) => acceptNumber(value, min, max),
			serialize: (value) => String(value),
		}),
		boolean: (): ValueCodec<boolean> => ({
			parse: (raw) => parseBooleanToken(raw) ?? null,
			accept: (value) => (typeof value === "boolean" ? value : null),
			serialize: (value) => String(value),
		}),
		stringArray: (validateItem?: (item: string) => boolean): ValueCodec<string[]> => ({
			parse: (raw) => {
				if (!raw) return null;

				const parsed = safeParseJson(raw);
				if (Array.isArray(parsed)) {
					return acceptStringArray(
						parsed.filter((item): item is string => typeof item === "string"),
						validateItem,
					);
				}

				return acceptStringArray(splitCommaList(raw), validateItem);
			},
			accept: (value) => acceptStringArray(value, validateItem),
			serialize: serializeStringArray,
		}),
		enum: <T extends string>(options: readonly T[]): ValueCodec<T> => ({
			parse: (raw) => acceptEnum(options, raw),
			accept: (value) => acceptEnum(options, value),
			serialize: (value) => value,
		}),
	};
}
