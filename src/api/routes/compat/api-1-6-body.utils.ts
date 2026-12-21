import { isRecord } from "@/utils/types/type.utils";

import type { RequestParts, Target, TargetRequestOptions } from "./api-1-6.utils";

/** What a target forwards as its body: buffered bytes, or the caller's body stream for a streamed raw upload. */
export type UploadBody = ArrayBuffer | ReadableStream<Uint8Array>;
export type ForwardedBody = string | UploadBody | null;

/** Declared length for a forwarded body: exact for buffered/string bodies, the caller's header for an untouched stream. */
export function forwardedBodyLength(forwarded: ForwardedBody, source: Request): string | null {
	if (typeof forwarded === "string") return String(Buffer.byteLength(forwarded));
	if (forwarded instanceof ArrayBuffer) return String(forwarded.byteLength);
	if (forwarded instanceof ReadableStream) return source.headers.get("content-length");

	return null;
}

/** The bytes JSON allows around a value: space, tab, line feed, carriage return. */
function isJsonWhitespace(code: number): boolean {
	return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

/**
 * Whether a forwarded body carries a JSON value at all: an empty or all-whitespace buffered body is no body,
 * exactly as parsing it yielded nothing before. Any other text counts as a body (only a full parse could
 * tell an invalid one apart), so the scan stops at the first non-whitespace byte of a real body.
 */
function hasForwardedBytes(upload: UploadBody): boolean {
	if (!(upload instanceof ArrayBuffer)) return true;
	const bytes = new Uint8Array(upload);
	for (const byte of bytes) {
		if (!isJsonWhitespace(byte)) return true;
	}

	return false;
}

/** The body one target forwards (and whether it carries one), resolved without parsing a passthrough target's caller body. */
export function resolveTargetBody(target: Target, upload: UploadBody, callerBody: unknown): { hasBody: boolean; payload: ForwardedBody } {
	if (target.raw === true) return { hasBody: false, payload: null };
	if (target.bodyText !== undefined) return { hasBody: true, payload: target.bodyText };
	if (target.passthrough === true && target.body === undefined) {
		return hasForwardedBytes(upload) ? { hasBody: true, payload: upload } : { hasBody: false, payload: null };
	}
	if (callerBody !== undefined && target.body === callerBody) return { hasBody: true, payload: upload };
	if (target.body !== undefined) return { hasBody: true, payload: JSON.stringify(target.body) };

	return { hasBody: false, payload: null };
}

/** Whether every header adjustment below would be a no-op, so the caller's headers can pass straight through. */
export function canForwardHeadersDirectly(
	source: Request,
	target: Target,
	hasBody: boolean,
	length: string | null,
	options: TargetRequestOptions,
): boolean {
	return (
		source.headers.get("content-length") === null &&
		length === null &&
		(!options.parseAnswer || source.headers.get("accept-encoding") === null) &&
		(target.raw === true ||
			(hasBody ? source.headers.get("content-type") === "application/json" : source.headers.get("content-type") === null))
	);
}

/**
 * Text-level splicing for 1.6 body transforms: prove the caller's JSON text is one complete object holding
 * none of the merged keys at the top level, then splice the merged members in after the opening brace
 * instead of parsing, spreading and re-stringifying the whole body. Anything the scan cannot prove ends
 * the splice at `undefined` and the caller runs the parse-and-merge fallback, so the inner route always
 * sees the same value either way.
 */

/** The index just after the next non-whitespace character at or after `start`. */
function skipJsonWs(text: string, start: number): number {
	let i = start;
	while (i < text.length && isJsonWhitespace(text.charCodeAt(i))) i++;

	return i;
}

/** Whether `text[start..end)` carries a backslash. Bounded to the span: an unbounded search for the next escape scans to the end of a long body for every top-level key. */
function hasJsonEscape(text: string, start: number, end: number): boolean {
	for (let j = start; j < end; j++) {
		if (text.charCodeAt(j) === 0x5c) return true;
	}

	return false;
}

/** The index just after the JSON string starting at `start`, or -1 when it never ends or carries a raw control. Escapes are skipped, never decoded, so the bytes survive untouched. */
function rawJsonStringEnd(text: string, start: number): number {
	let i = start + 1;
	while (i < text.length) {
		const code = text.charCodeAt(i);
		if (code === 0x5c) {
			i += 2;
			continue;
		}
		if (code === 0x22) return i + 1;
		if (code < 0x20) return -1;
		i++;
	}

	return -1;
}

function isJsonDigit(code: number): boolean {
	return code >= 0x30 && code <= 0x39;
}

/** The index just after the run of digits at `start`. */
function scanJsonDigits(text: string, start: number, end: number): number {
	let i = start;
	while (i < end && isJsonDigit(text.charCodeAt(i))) i++;

	return i;
}

function isJsonLiteral(text: string, start: number, end: number, word: string): boolean {
	if (end - start !== word.length) return false;
	for (let j = 0; j < word.length; j++) {
		if (text.charCodeAt(start + j) !== word.charCodeAt(j)) return false;
	}

	return true;
}

/** Whether `text[start..end)` is a JSON number (`-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?`). */
function isJsonNumberToken(text: string, start: number, end: number): boolean {
	let i = start;
	if (text.charCodeAt(i) === 0x2d) i++;
	const first = text.charCodeAt(i);
	if (first === 0x30) {
		i++;
	} else if (first >= 0x31 && first <= 0x39) {
		i = scanJsonDigits(text, i, end);
	} else {
		return false;
	}
	if (text.charCodeAt(i) === 0x2e) {
		i++;
		if (i >= end || !isJsonDigit(text.charCodeAt(i))) return false;
		i = scanJsonDigits(text, i, end);
	}
	const exponent = text.charCodeAt(i);
	if (exponent === 0x65 || exponent === 0x45) {
		i++;
		const sign = text.charCodeAt(i);
		if (sign === 0x2b || sign === 0x2d) i++;
		if (i >= end || !isJsonDigit(text.charCodeAt(i))) return false;
		i = scanJsonDigits(text, i, end);
	}

	return i === end;
}

/** Whether `text[start..end)` is a JSON literal or number primitive. */
function isJsonPrimitiveToken(text: string, start: number, end: number): boolean {
	return (
		isJsonLiteral(text, start, end, "true") ||
		isJsonLiteral(text, start, end, "false") ||
		isJsonLiteral(text, start, end, "null") ||
		isJsonNumberToken(text, start, end)
	);
}

/**
 * The index just after the JSON value at `start`: strings and brackets are delimited escape-aware, and
 * primitives must be a literal or a well-formed number, so a value the JSON parser would refuse ends the
 * scan at -1. Nesting past 64 levels also ends it; the caller falls back to parsing, never to a guess.
 */
function rawJsonValueEnd(text: string, start: number, depth: number): number {
	const i = skipJsonWs(text, start);
	const code = text.charCodeAt(i);
	if (code === 0x22) return rawJsonStringEnd(text, i);
	if (code === 0x7b || code === 0x5b) {
		if (depth > 64) return -1;
		if (code === 0x7b) return rawJsonObjectEnd(text, i, depth);

		return rawJsonArrayEnd(text, i, depth);
	}
	let end = i;
	while (end < text.length) {
		const c = text.charCodeAt(end);
		if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x2c || c === 0x7d || c === 0x5d) break;
		end++;
	}
	if (end <= i) return -1;

	return isJsonPrimitiveToken(text, i, end) ? end : -1;
}

function rawJsonObjectEnd(text: string, start: number, depth: number): number {
	let i = skipJsonWs(text, start + 1);
	if (text.charCodeAt(i) === 0x7d) return i + 1;
	for (;;) {
		if (text.charCodeAt(i) !== 0x22) return -1;
		const keyEnd = rawJsonStringEnd(text, i);
		if (keyEnd === -1) return -1;
		i = skipJsonWs(text, keyEnd);
		if (text.charCodeAt(i) !== 0x3a) return -1;
		const valueEnd = rawJsonValueEnd(text, i + 1, depth + 1);
		if (valueEnd === -1) return -1;
		i = skipJsonWs(text, valueEnd);
		const code = text.charCodeAt(i);
		if (code === 0x7d) return i + 1;
		if (code !== 0x2c) return -1;
		i = skipJsonWs(text, i + 1);
	}
}

function rawJsonArrayEnd(text: string, start: number, depth: number): number {
	let i = skipJsonWs(text, start + 1);
	if (text.charCodeAt(i) === 0x5d) return i + 1;
	for (;;) {
		const valueEnd = rawJsonValueEnd(text, i, depth + 1);
		if (valueEnd === -1) return -1;
		i = skipJsonWs(text, valueEnd);
		const code = text.charCodeAt(i);
		if (code === 0x5d) return i + 1;
		if (code !== 0x2c) return -1;
		i = skipJsonWs(text, i + 1);
	}
}

/** Whether the raw string token `text[start..end)` is exactly `"<key>"` for one of `keys`, with no escapes. */
function isExtraKey(text: string, start: number, end: number, keys: readonly string[]): boolean {
	for (const key of keys) {
		if (end - start !== key.length + 2) continue;
		let matches = true;
		for (let j = 0; j < key.length; j++) {
			if (text.charCodeAt(start + 1 + j) !== key.charCodeAt(j)) {
				matches = false;
				break;
			}
		}
		if (matches) return true;
	}

	return false;
}

/**
 * `[closingBrace, memberCount]` for the object whose members start at `start` (just after its opening
 * brace), or `undefined` when the text is not shaped like complete members holding none of `keys` at the
 * top level. An escaped key ends the scan: it could decode to one of `keys` while never spelling it raw.
 */
function scanTopLevelMembers(text: string, keys: readonly string[], start: number): readonly [number, number] | undefined {
	let i = skipJsonWs(text, start);
	if (text.charCodeAt(i) === 0x7d) return [i, 0];
	let members = 0;
	for (;;) {
		if (text.charCodeAt(i) !== 0x22) return undefined;
		const keyEnd = rawJsonStringEnd(text, i);
		if (keyEnd === -1) return undefined;
		if (hasJsonEscape(text, i + 1, keyEnd)) return undefined;
		if (isExtraKey(text, i, keyEnd, keys)) return undefined;
		i = skipJsonWs(text, keyEnd);
		if (text.charCodeAt(i) !== 0x3a) return undefined;
		const valueEnd = rawJsonValueEnd(text, i + 1, 0);
		if (valueEnd === -1) return undefined;
		members++;
		i = skipJsonWs(text, valueEnd);
		const code = text.charCodeAt(i);
		if (code === 0x7d) return [i, members];
		if (code !== 0x2c) return undefined;
		i = skipJsonWs(text, i + 1);
	}
}

/**
 * `text` with `fragment` (serialized `"key":value` members) spliced in as the first member(s), when the
 * scan proves `text` is one complete JSON object holding none of `keys` at the top level; `undefined`
 * otherwise (not an object, a key `extra` overrides already present — where the inner parser's last-wins
 * outcome must stay the parse-and-merge one — or any shape the scan cannot delimit). Splicing copies the
 * caller's bytes untouched, so escapes, duplicate non-`extra` keys and number spellings reach the inner
 * parser exactly as sent.
 */
export function insertBodyExtra(text: string, keys: readonly string[], fragment: string): string | undefined {
	const brace = skipJsonWs(text, 0);
	if (text.charCodeAt(brace) !== 0x7b) return undefined;
	const scanned = scanTopLevelMembers(text, keys, brace + 1);
	if (scanned === undefined) return undefined;
	const [close, members] = scanned;
	if (skipJsonWs(text, close + 1) !== text.length) return undefined;
	if (fragment === "") return text;

	return `${text.slice(0, brace + 1)}${fragment}${members === 0 ? "" : ","}${text.slice(brace + 1)}`;
}

/** A body transform with a raw-text fast path: `bodyText` splices `extra` into the caller's JSON text when the text alone proves the merged value; `body` is the parse-and-merge fallback for every other case. */
export interface BodyTransform {
	body: (parts: RequestParts) => unknown;
	bodyText: (parts: RequestParts) => string | undefined;
}

/** `JSON.stringify` is typed as always returning text, but returns `undefined` for `undefined`, function and symbol values. */
function stringifyJsonValue(value: unknown): string | undefined {
	return JSON.stringify(value);
}

/** The caller's body with `extra` merged over it (an object body only). */
export function withBody(extra: Record<string, unknown>): BodyTransform {
	const keys = Object.keys(extra);
	const fragment = keys
		.flatMap((key) => {
			const value = stringifyJsonValue(extra[key]);

			return value === undefined ? [] : [`${JSON.stringify(key)}:${value}`];
		})
		.join(",");

	return {
		body: (parts) => ({ ...(isRecord(parts.body) ? parts.body : {}), ...extra }),
		bodyText: (parts) => (parts.bodyText === undefined ? undefined : insertBodyExtra(parts.bodyText, keys, fragment)),
	};
}
