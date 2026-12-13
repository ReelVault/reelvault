import type { RealtimeWireEvent } from "./realtime.types";

/**
 * Rebuilds the pre-sequencing wire shape from the canonical compact frame. Only
 * the `data` value is duplicated; the fixed prefix and timestamp are reused
 * verbatim, so no second `JSON.stringify` of the payload is needed. The sole
 * producer of a wire (`buildWireEvent`) sets `timestamp` from
 * `new Date(at).toISOString()`, whose characters never need JSON escaping, so
 * quoting it verbatim here is byte-identical to `JSON.stringify(timestamp)`.
 */
export function legacyEnvelope(wire: RealtimeWireEvent): string {
	const data = wire.compact.slice(wire.dataStart, wire.dataEnd);

	return `${wire.compact.slice(0, wire.dataEnd)},"payload":${data},"occurredAt":"${wire.timestamp}"}`;
}

/** Fixed bytes around the duplicated data and quoted timestamp in the legacy frame: `,"payload":`, `,"occurredAt":` and the closing brace. */
const LEGACY_ENVELOPE_FIXED_BYTES = Buffer.byteLength(',"payload":', "utf8") + Buffer.byteLength(',"occurredAt":', "utf8") + 1;

/**
 * UTF-8 length of the legacy envelope for a compact frame of `compactBytes`
 * bytes, without building it. The prefix before `data` (fixed keys, numeric
 * version and seq, the ASCII event name and the ISO timestamp built in
 * `serializeMessage`) is ASCII, so its byte length is the `dataStart` char
 * offset and the data slice bytes follow from the compact total minus that
 * prefix and the closing brace. The ISO timestamp is 24 ASCII chars needing
 * no JSON escaping, so its quoted form is `timestampLength + 2`. The data
 * counts again for the `payload` alias; the replay budget keeps its exact
 * legacy byte accounting.
 */
export function legacyBytesForCompact(compactBytes: number, dataStart: number, timestampLength: number): number {
	const dataBytes = compactBytes - dataStart - 1;

	return compactBytes - 1 + dataBytes + LEGACY_ENVELOPE_FIXED_BYTES + timestampLength + 2;
}

export function legacyByteLength(wire: RealtimeWireEvent): number {
	return legacyBytesForCompact(wire.compactBytes, wire.dataStart, wire.timestamp.length);
}
