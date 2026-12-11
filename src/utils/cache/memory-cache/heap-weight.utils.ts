/**
 * UTF-16 heap approximation for JSON-shaped cached values. Strings on V8's
 * heap cost two bytes per code unit, plus the object/array slots that
 * `JSON.stringify` renders. Used only at cache insert time, where the value
 * has already been parsed from an external response.
 */
export function estimateJsonHeapBytes(value: unknown): number {
	return JSON.stringify(value).length * 2;
}
