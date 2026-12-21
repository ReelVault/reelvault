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
 * A class instance crosses as a plain record of its own data plus its methods
 * as callback references - the one shape structured clone would otherwise
 * silently strip (its prototype is lost, so its methods would vanish).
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
/** Marker of a serialized `Response`: a Response itself is not structured-cloneable. */
const PLUGIN_WORKER_RESPONSE_KEY = "__pluginWorkerResponse";

interface PluginWorkerResponsePayload {
	status: number;
	statusText: string;
	headers: Array<[string, string]>;
	body?: ArrayBuffer | undefined;
}

/** A serialized Response plus the fresh body buffer to move, not clone, when the value is posted. */
export interface PluginWorkerSerializedResponse {
	value: Record<string, unknown>;
	transfer: ArrayBuffer[];
}

/**
 * Reads a Response into cloneable data: status, statusText, headers and the
 * buffered body bytes. The far side rebuilds an equivalent Response from it;
 * `url`, `redirected` and `type` are transport facts the Response constructor
 * cannot set, so they do not cross the bridge.
 *
 * The body buffer is fresh (read from this Response) and owned by the caller:
 * pass `transfer` to the post that carries `value` so it is moved instead of
 * copied, and do not reuse `value` afterwards - the buffer detaches.
 */
export async function serializePluginWorkerResponse(response: Response): Promise<PluginWorkerSerializedResponse> {
	let body: ArrayBuffer | undefined;
	if (response.body !== null) body = await response.arrayBuffer();
	const payload: PluginWorkerResponsePayload = {
		status: response.status,
		statusText: response.statusText,
		headers: [...response.headers],
		...(body === undefined ? {} : { body }),
	};

	return { value: { [PLUGIN_WORKER_RESPONSE_KEY]: payload }, transfer: body === undefined ? [] : [body] };
}

/** Rebuilds the Response a serialized value described; every other value is returned unchanged. */
export function restorePluginWorkerResponse(value: unknown): unknown {
	if (!isPlainRecord(value)) return value;
	const serialized = value[PLUGIN_WORKER_RESPONSE_KEY];
	if (!isPlainRecord(serialized)) return value;

	const status = typeof serialized.status === "number" ? serialized.status : 200;
	const statusText = typeof serialized.statusText === "string" ? serialized.statusText : "";
	let headers: Array<[string, string]> = [];
	if (Array.isArray(serialized.headers)) {
		headers = serialized.headers.filter((entry): entry is [string, string] => Array.isArray(entry) && entry.length === 2);
	}
	const body = serialized.body instanceof ArrayBuffer ? serialized.body : undefined;

	try {
		return new Response(body ?? null, { status, statusText, headers });
	} catch {
		// A status the constructor refuses (outside 200-599) came from a corrupt
		// payload, not from a real Response; keep the raw data visible instead.
		return value;
	}
}

/** True only for object literals (and null-prototype records): class instances keep their native clone form. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null) return false;

	const prototype: unknown = Object.getPrototypeOf(value);

	return prototype === Object.prototype || prototype === null;
}

/**
 * A user-defined class instance: tagged like a plain object (so a Date, Map,
 * Blob or typed array keeps its native clone form) but with its own prototype.
 */
function isClassInstance(value: object): boolean {
	return Object.prototype.toString.call(value) === "[object Object]" && !isPlainRecord(value);
}

function isAsyncIterable(value: unknown): value is AsyncIterable<Uint8Array> {
	if ((typeof value !== "object" && typeof value !== "function") || value === null) return false;

	return typeof Reflect.get(value, Symbol.asyncIterator) === "function";
}

function isCallback(value: unknown): value is (...args: unknown[]) => unknown {
	return typeof value === "function";
}

/**
 * Copies the entries a walk already visited, for a container that turned out
 * to change later. Only a changed container pays for the copy; an unchanged
 * one keeps its identity and allocates nothing.
 */
function copyRecordPrefix(entries: Array<[string, unknown]>, end: number): Record<string, unknown> {
	const copy: Record<string, unknown> = {};
	for (const [key, item] of entries.slice(0, end)) copy[key] = item;

	return copy;
}

function encodeArray(items: unknown[], transfer: PluginWorkerValueTransfer, ancestors: WeakSet<object>): unknown[] {
	let encoded: unknown[] | undefined;
	for (let index = 0; index < items.length; index += 1) {
		const item = items[index];
		const next = encodeValue(item, transfer, ancestors);
		if (!encoded) {
			if (next === item) continue;
			// First changed child: copy the prefix and keep filling. The prefix is
			// pushed item by item so a hole reads as undefined, like the iteration.
			encoded = [];
			for (let prior = 0; prior < index; prior += 1) encoded.push(items[prior]);
		}
		encoded.push(next);
	}

	return encoded ?? items;
}

function encodeRecord(
	record: Record<string, unknown>,
	transfer: PluginWorkerValueTransfer,
	ancestors: WeakSet<object>,
): Record<string, unknown> {
	const entries = Object.entries(record);
	let encoded: Record<string, unknown> | undefined;
	for (const [index, [key, item]] of entries.entries()) {
		const next = encodeValue(item, transfer, ancestors);
		if (!encoded) {
			if (next === item) continue;
			encoded = copyRecordPrefix(entries, index);
		}
		encoded[key] = next;
	}

	return encoded ?? record;
}

/**
 * A class instance crosses as a plain record of its own enumerable data and
 * its callable surface: own functions and every method on the prototype chain,
 * bound to the instance. The far side receives a plain object - class identity
 * and accessors are not carried (accessors are skipped, so encoding never runs
 * a getter).
 */
function encodeClassInstance(instance: object, transfer: PluginWorkerValueTransfer, ancestors: WeakSet<object>): unknown {
	let changed = false;
	const encoded: Record<string, unknown> = {};
	for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(instance))) {
		// Data property only, own keys included: an accessor is never run while
		// encoding (the prototype walk below applies the same rule).
		if (!descriptor.enumerable || !("value" in descriptor)) continue;
		const item: unknown = descriptor.value;
		const next = encodeValue(item, transfer, ancestors);
		if (next !== item) changed = true;
		encoded[key] = next;
	}

	let prototype: object | null = Reflect.getPrototypeOf(instance);
	while (prototype && prototype !== Object.prototype && prototype !== Function.prototype) {
		for (const key of Object.getOwnPropertyNames(prototype)) {
			if (key === "constructor" || Object.hasOwn(encoded, key)) continue;
			const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
			// Data property only: reading through Reflect.get below must never run a getter.
			if (!descriptor || !("value" in descriptor)) continue;
			const method: unknown = Reflect.get(prototype, key);
			if (typeof method !== "function") continue;
			// A wrapper instead of bind(): it keeps the instance as `this` and stays typed.
			const callable = (...args: unknown[]): unknown => Reflect.apply(method, instance, args);
			encoded[key] = encodeValue(callable, transfer, ancestors);
			changed = true;
		}
		prototype = Reflect.getPrototypeOf(prototype);
	}

	return changed ? encoded : instance;
}

/** Replaces functions and byte streams with references the peer can resolve. */
export function encodePluginWorkerValue(value: unknown, transfer: PluginWorkerValueTransfer): unknown {
	return encodeValue(value, transfer, new WeakSet<object>());
}

function encodeValue(value: unknown, transfer: PluginWorkerValueTransfer, ancestors: WeakSet<object>): unknown {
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

	if (typeof value !== "object" || value === null) return value;
	// Already on this path: hand the value over as-is. Structured clone keeps
	// cycles; anything it cannot clone (a callback reached only through the
	// cycle) fails loudly when the message is posted.
	if (ancestors.has(value)) return value;

	ancestors.add(value);
	try {
		if (Array.isArray(value)) return encodeArray(value, transfer, ancestors);
		if (isPlainRecord(value)) return encodeRecord(value, transfer, ancestors);
		if (isClassInstance(value)) return encodeClassInstance(value, transfer, ancestors);

		return value;
	} finally {
		ancestors.delete(value);
	}
}

function decodeRecord(record: Record<string, unknown>, transfer: PluginWorkerValueTransfer): Record<string, unknown> {
	const entries = Object.entries(record);
	let decoded: Record<string, unknown> | undefined;
	for (const [index, [key, item]] of entries.entries()) {
		const next = decodePluginWorkerValue(item, transfer);
		if (!decoded) {
			if (next === item) continue;
			decoded = copyRecordPrefix(entries, index);
		}
		decoded[key] = next;
	}

	return decoded ?? record;
}

function decodeArray(items: unknown[], transfer: PluginWorkerValueTransfer): unknown[] {
	let decoded: unknown[] | undefined;
	for (let index = 0; index < items.length; index += 1) {
		// Array.prototype.map skips holes; a hole carries nothing to decode and stays one.
		if (!(index in items)) continue;
		const item = items[index];
		const next = decodePluginWorkerValue(item, transfer);
		if (!decoded) {
			if (next === item) continue;
			decoded = [];
			decoded.length = items.length;
			for (let prior = 0; prior < index; prior += 1) {
				if (prior in items) decoded[prior] = items[prior];
			}
		}
		decoded[index] = next;
	}

	return decoded ?? items;
}

/** Resolves references back into callable functions and pullable byte streams. */
export function decodePluginWorkerValue(value: unknown, transfer: PluginWorkerValueTransfer): unknown {
	if (Array.isArray(value)) return decodeArray(value, transfer);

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
