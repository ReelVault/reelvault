/**
 * Value transfer across the worker bridge.
 *
 * `postMessage` already carries structured-cloneable data (plain objects,
 * arrays, Date, Map, Set, Blob, typed arrays). Two kinds of value cannot cross
 * as data and get a reference instead:
 *
 * - a function becomes a callback reference: the receiving side asks the
 *   sending side to run it under that id;
 * - an `AsyncIterable<Uint8Array>` becomes a stream reference, pumped by the
 *   stream channel one pulled chunk at a time.
 *
 * Everything else is passed through untouched, so a value that needs neither
 * keeps its exact identity (Dates stay Dates, typed arrays stay typed arrays).
 */

export interface PluginWorkerValueTransfer {
	/** Registers a local function the peer may call by id. */
	registerCallback?: ((callback: (...args: unknown[]) => unknown) => number) | undefined;
	/** Rebuilds a peer function registered under `id`. */
	resolveCallback?: ((id: number) => ((...args: unknown[]) => unknown) | undefined) | undefined;
	/** Registers a local byte stream the peer may pull by id. */
	registerStream?: ((stream: AsyncIterable<Uint8Array>) => number) | undefined;
	/** Rebuilds a peer byte stream registered under `id`. */
	resolveStream?: ((id: number) => AsyncIterable<Uint8Array> | undefined) | undefined;
}

export const PLUGIN_WORKER_CALLBACK_KEY = "__pluginWorkerCallback";
export const PLUGIN_WORKER_STREAM_KEY = "__pluginWorkerStream";

/** True only for object literals (and null-prototype records): class instances keep their native clone form. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null) return false;

	const prototype: unknown = Object.getPrototypeOf(value);

	return prototype === Object.prototype || prototype === null;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<Uint8Array> {
	if ((typeof value !== "object" && typeof value !== "function") || value === null) return false;

	return typeof Reflect.get(value, Symbol.asyncIterator) === "function";
}

function isCallback(value: unknown): value is (...args: unknown[]) => unknown {
	return typeof value === "function";
}

function encodeArray(items: unknown[], transfer: PluginWorkerValueTransfer): unknown[] {
	let changed = false;
	const encoded: unknown[] = [];
	for (const item of items) {
		const next = encodePluginWorkerValue(item, transfer);
		if (next !== item) changed = true;
		encoded.push(next);
	}

	return changed ? encoded : items;
}

function encodeRecord(record: Record<string, unknown>, transfer: PluginWorkerValueTransfer): Record<string, unknown> {
	let changed = false;
	const encoded: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(record)) {
		const next = encodePluginWorkerValue(item, transfer);
		if (next !== item) changed = true;
		encoded[key] = next;
	}

	return changed ? encoded : record;
}

/** Replaces functions and byte streams with references the peer can resolve. */
export function encodePluginWorkerValue(value: unknown, transfer: PluginWorkerValueTransfer): unknown {
	if (isCallback(value)) {
		const register = transfer.registerCallback;
		if (!register) throw new Error("This direction of the plugin worker bridge cannot carry a function");

		return { [PLUGIN_WORKER_CALLBACK_KEY]: register(value) };
	}

	if (isAsyncIterable(value)) {
		const register = transfer.registerStream;
		if (!register) throw new Error("This direction of the plugin worker bridge cannot carry a stream");

		return { [PLUGIN_WORKER_STREAM_KEY]: register(value) };
	}

	if (Array.isArray(value)) return encodeArray(value, transfer);
	if (isPlainRecord(value)) return encodeRecord(value, transfer);

	return value;
}

function decodeRecord(record: Record<string, unknown>, transfer: PluginWorkerValueTransfer): Record<string, unknown> {
	let changed = false;
	const decoded: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(record)) {
		const next = decodePluginWorkerValue(item, transfer);
		if (next !== item) changed = true;
		decoded[key] = next;
	}

	return changed ? decoded : record;
}

/** Resolves references back into callable functions and pullable byte streams. */
export function decodePluginWorkerValue(value: unknown, transfer: PluginWorkerValueTransfer): unknown {
	if (Array.isArray(value)) return value.map((item) => decodePluginWorkerValue(item, transfer));

	if (isPlainRecord(value)) {
		const callbackId = value[PLUGIN_WORKER_CALLBACK_KEY];
		if (typeof callbackId === "number") {
			const callback = transfer.resolveCallback?.(callbackId);
			if (!callback) throw new Error(`Unknown plugin worker callback: ${callbackId}`);

			return callback;
		}

		const streamId = value[PLUGIN_WORKER_STREAM_KEY];
		if (typeof streamId === "number") {
			const stream = transfer.resolveStream?.(streamId);
			if (!stream) throw new Error(`Unknown plugin worker stream: ${streamId}`);

			return stream;
		}

		return decodeRecord(value, transfer);
	}

	return value;
}
