/**
 * UTF-16 heap approximation for JSON-shaped cached values, in the same units
 * as the serialized weigh it replaces (`JSON.stringify(value).length * 2`):
 * two bytes per code unit plus slot constants. The walker counts string
 * lengths instead of building the serialized copy, so inserting a large
 * provider result allocates no payload-sized string. Escapes are not
 * counted, so text dense in quotes or control characters weighs low.
 */
import { isRecord } from "@/utils/types/type.utils";

const NULL_TOKEN_BYTES = 8; // "null" (and "true")
const FALSE_TOKEN_BYTES = 10; // "false"
const NUMBER_TOKEN_BYTES = 10; // a typical 5-code-unit number token
const STRING_QUOTE_BYTES = 4; // the two surrounding quotes
const EMPTY_STRUCTURE_BYTES = 4; // "{}" or "[]"
const SEPARATOR_BYTES = 2; // one comma, or the colon after a key

export function estimateJsonHeapBytes(value: unknown): number {
	if (value === null) return NULL_TOKEN_BYTES;

	if (typeof value === "string") return value.length * 2 + STRING_QUOTE_BYTES;
	if (typeof value === "number") return NUMBER_TOKEN_BYTES;
	if (typeof value === "boolean") return value ? NULL_TOKEN_BYTES : FALSE_TOKEN_BYTES;

	if (Array.isArray(value)) return weighArray(value);
	if (isRecord(value)) return weighObject(value);

	return 0;
}

/** Values JSON drops from objects and renders as null inside arrays. */
function isOmittedFromJson(value: unknown): boolean {
	const kind = typeof value;

	return kind === "undefined" || kind === "function" || kind === "symbol" || kind === "bigint";
}

function weighArray(values: readonly unknown[]): number {
	let total = EMPTY_STRUCTURE_BYTES;
	for (let index = 0; index < values.length; index++) {
		if (index > 0) total += SEPARATOR_BYTES;

		const item: unknown = values[index];
		if (isOmittedFromJson(item)) {
			total += NULL_TOKEN_BYTES; // JSON renders a hole as null
		} else {
			total += estimateJsonHeapBytes(item);
		}
	}

	return total;
}

function weighObject(record: Record<string, unknown>): number {
	let total = EMPTY_STRUCTURE_BYTES;
	let first = true;
	for (const key of Object.keys(record)) {
		const item = record[key];
		if (isOmittedFromJson(item)) continue;

		if (!first) total += SEPARATOR_BYTES;
		first = false;
		total += key.length * 2 + STRING_QUOTE_BYTES + SEPARATOR_BYTES + estimateJsonHeapBytes(item);
	}

	return total;
}
