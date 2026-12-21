import { pathToFileURL } from "node:url";

import type { Logger, LogLevel, LogMeta } from "@reelvault/sdk/common/logger";
import { type ConfigDefinition, isConfigDefinition, type PluginConfig, type ReelVaultPlugin } from "@reelvault/sdk/plugin";

import { isReelVaultPlugin } from "@/plugins/lifecycle/plugin-loader.utils";
import { detach } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { isNullish, isRecord } from "@/utils/types/type.utils";

import {
	PLUGIN_WORKER_LOG_BATCH_SIZE,
	PLUGIN_WORKER_RETAINED_CALLBACK_SURFACES,
	PLUGIN_WORKER_SUPPORTED_HOST_SURFACES,
	PLUGIN_WORKER_SYNC_HOST_SURFACES,
} from "./plugin-worker.constants";
import {
	pluginWorkerAbortedError,
	pluginWorkerUnavailableError,
	pluginWorkerUnsupportedError,
	rehydratePluginWorkerError,
	serializePluginWorkerError,
} from "./plugin-worker.errors";
import { currentPluginWorkerCallbackScope, type PluginWorkerCallbackScope, runInPluginWorkerCallbackScope } from "./plugin-worker.store";
import { PluginWorkerStreamChannel } from "./plugin-worker.stream";
import type {
	PluginWorkerCallbackMessage,
	PluginWorkerCommand,
	PluginWorkerErrorMessage,
	PluginWorkerEvent,
	PluginWorkerHostCallbackInvokeMessage,
	PluginWorkerHostDescription,
	PluginWorkerHostEntry,
	PluginWorkerInitMessage,
	PluginWorkerInvokeMessage,
	PluginWorkerLifecycleMessage,
	PluginWorkerLogEntry,
	PluginWorkerResultMessage,
	PluginWorkerSerializedError,
	PluginWorkerSetupMessage,
} from "./plugin-worker.types";
import {
	decodePluginWorkerValue,
	encodePluginWorkerValue,
	type PluginWorkerValueTransfer,
	restorePluginWorkerResponse,
} from "./plugin-worker.utils";

/**
 * Worker entry of the worker-per-plugin runtime.
 *
 * This file is server code running inside the Worker: it imports the plugin
 * from the stable package path the adapter named, builds the host proxy the
 * plugin's setup() receives, and serves the protocol. Plugin code never sees
 * the real host; every capability it uses is one `invoke` the main thread
 * executes against the real `PluginHost`.
 */

type PluginHandler = (...args: unknown[]) => unknown;
type HostCaller = (method: string, args: unknown[]) => Promise<unknown>;

interface PendingInvoke {
	resolve: (value: unknown) => void;
	reject: (error: unknown) => void;
	parentId: number | undefined;
}

let pluginId = "";
let loadedPlugin: ReelVaultPlugin | undefined;
let nextCallbackId = 1;
let nextInvokeId = 1;

const streams = new PluginWorkerStreamChannel((message) => postToMain(message));
const callbacks = new Map<number, PluginHandler>();
/** Callbacks a host call owns: released when its reply settles, unlike registration callbacks. */
const callOwnedCallbacks = new Map<number, number[]>();
const callbackScopes = new Map<number, PluginWorkerCallbackScope>();
const pendingInvokes = new Map<number, PendingInvoke>();
/** The callback list of the host call whose arguments are being encoded right now. */
let encodingCallCallbacks: number[] | undefined;
const transfer: PluginWorkerValueTransfer = {
	registerCallback: (callback) => {
		const id = nextCallbackId;
		nextCallbackId += 1;
		callbacks.set(id, callback);
		encodingCallCallbacks?.push(id);

		return id;
	},
	resolveCallback:
		(id) =>
		(...args: unknown[]) =>
			invokeHostCallback(id, args),
	registerStream: (stream) => streams.sendStream(stream),
	resolveStream: (id) => streams.receiveStream(id),
};

/** Same `m:ss.mmm` shape the main-thread logger prints; the original is module-private there. */
function formatDuration(ms: number): string {
	const totalSeconds = Math.floor(ms / 1000);
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	const millis = Math.floor(ms % 1000)
		.toString()
		.padStart(3, "0");

	return `${minutes}:${seconds.toString().padStart(2, "0")}.${millis}`;
}

/**
 * Levels the host logger accepts, from the handshake. Undefined until then:
 * every line crosses, which is never wrong, just not free.
 *
 * The handshake mirrors the host asynchronously, so after a level is loosened a
 * line written before the message is processed is still dropped (the window is
 * one port queue). Tightening never loses a line: anything that crosses is
 * gated again by the host logger.
 */
let enabledLogLevels: ReadonlySet<LogLevel> | undefined;

function isLogLevelEnabled(level: LogLevel): boolean {
	return enabledLogLevels === undefined || enabledLogLevels.has(level);
}

/** Accepted log lines not posted yet; one crossed message carries the whole batch. */
let pendingLogs: PluginWorkerLogEntry[] = [];
let logFlushScheduled = false;

/**
 * One entry the structured clone refuses (a function in meta) must not take the
 * whole batch down or escape as an unhandled microtask error: retry line by line,
 * keep what crosses, and report what was dropped.
 */
function postLogEntriesIndividually(entries: PluginWorkerLogEntry[]): void {
	let dropped = 0;
	for (const entry of entries) {
		try {
			Reflect.apply(globalThis.postMessage, globalThis, [{ type: "log", entries: [entry] }]);
		} catch {
			dropped += 1;
		}
	}
	if (dropped === 0) return;
	Reflect.apply(globalThis.postMessage, globalThis, [
		{
			type: "log",
			entries: [{ level: "error", message: `Dropped ${dropped} plugin log line(s) that could not cross the worker boundary` }],
		},
	]);
}

function flushLogs(): void {
	logFlushScheduled = false;
	if (pendingLogs.length === 0) return;
	const entries = pendingLogs;
	pendingLogs = [];
	try {
		Reflect.apply(globalThis.postMessage, globalThis, [{ type: "log", entries }]);
	} catch {
		postLogEntriesIndividually(entries);
	}
}

function postLog(entry: PluginWorkerLogEntry): void {
	pendingLogs.push(entry);
	if (pendingLogs.length >= PLUGIN_WORKER_LOG_BATCH_SIZE) {
		flushLogs();

		return;
	}
	if (logFlushScheduled) return;
	logFlushScheduled = true;
	queueMicrotask(flushLogs);
}

/**
 * One worker logger per child context. Log lines are batched and posted,
 * never awaited, so plugin code (and setup) never blocks on logging, and a
 * level the host logger would drop costs no bridge message at all.
 */
function createWorkerLogger(childContext: LogMeta = {}): Logger {
	const childContextIsEmpty = Object.keys(childContext).length === 0;
	/**
	 * The meta one entry carries, or undefined when there is nothing to send;
	 * always a fresh object, since a caller may still mutate its meta while the
	 * line waits in the batch.
	 */
	const entryMeta = (meta: LogMeta | undefined): LogMeta | undefined => {
		if (isNullish(meta)) return childContextIsEmpty ? undefined : { ...childContext };
		if (childContextIsEmpty && Object.keys(meta).length === 0) return undefined;

		return { ...childContext, ...meta };
	};
	const write = (level: LogLevel, message: string, meta?: LogMeta): void => {
		if (!isLogLevelEnabled(level)) return;
		const merged = entryMeta(meta);
		if (merged === undefined) {
			postLog({ level, message });

			return;
		}
		postLog({ level, message, meta: merged });
	};
	const writeError = (level: "error" | "fatal", message: string, error?: unknown, meta?: LogMeta): void => {
		if (!isLogLevelEnabled(level)) return;
		const merged = entryMeta(meta);
		postLog({
			level,
			message,
			...(merged === undefined ? {} : { meta: merged }),
			...(error === undefined ? {} : { error: serializePluginWorkerError(error) }),
		});
	};

	const logger: Logger = {
		trace: (message, meta) => write("trace", message, meta),
		debug: (message, meta) => write("debug", message, meta),
		info: (message, meta) => write("info", message, meta),
		warn: (message, meta) => write("warn", message, meta),
		error: (message, error, meta) => writeError("error", message, error, meta),
		fatal: (message, error, meta) => writeError("fatal", message, error, meta),
		child: (context) => createWorkerLogger({ ...childContext, ...context }),
		time: (label, meta) => {
			const startedAt = performance.now();
			write("info", label, meta);

			return (finishLabel, finishMeta) => {
				const durationMs = Math.round(performance.now() - startedAt);
				write("info", finishLabel, { ...finishMeta, durationMs, duration: formatDuration(durationMs) });
			};
		},
	};

	return logger;
}

const hostLogger = createWorkerLogger();

/**
 * `postMessage` through `Reflect.apply` keeps the worker's one-argument
 * signature. Queued log lines go first, so a later message never overtakes
 * lines written before it.
 */
function postToMain(message: PluginWorkerEvent): void {
	flushLogs();
	Reflect.apply(globalThis.postMessage, globalThis, [message]);
}

function requirePlugin(): ReelVaultPlugin {
	if (!loadedPlugin) {
		throw new DomainError("internal", "Plugin module is not loaded in this worker", {
			code: "plugin.load_failed",
			params: { pluginId },
		});
	}

	return loadedPlugin;
}

/** Imports the plugin from the stable package path; a fresh worker starts with a fresh module registry. */
async function initialize(message: PluginWorkerInitMessage): Promise<void> {
	pluginId = message.pluginId;
	try {
		const module: unknown = await import(pathToFileURL(message.entryPath).href);
		const candidate = isRecord(module) ? module.default : undefined;
		if (!candidate) {
			throw new DomainError("validation", `Plugin ${message.pluginId} is missing a default export`, {
				code: "plugin.export_missing",
				params: { plugin: message.pluginId },
			});
		}
		if (!isReelVaultPlugin(candidate)) {
			throw new DomainError("validation", `Plugin ${message.pluginId} has an invalid default export`, {
				code: "plugin.export_invalid",
				params: { plugin: message.pluginId },
			});
		}
		loadedPlugin = candidate;
		// The admin form and the strict save validation need the field specs on
		// the main thread; they are plain data, unlike the definition's parse().
		const configFields = isRecord(candidate) && isConfigDefinition(candidate.config) ? candidate.config.fields : undefined;
		postToMain(configFields === undefined ? { type: "loaded" } : { type: "loaded", configFields });
	} catch (error) {
		postToMain({ type: "load-failed", error: serializePluginWorkerError(error) });
	}
}

/** The plugin's own config schema parses the stored values here, exactly as the loader does in process. */
function resolveHostConfig(plugin: ReelVaultPlugin, raw: unknown): PluginConfig {
	const definition: ConfigDefinition | undefined = isRecord(plugin) && isConfigDefinition(plugin.config) ? plugin.config : undefined;
	const values: unknown = definition ? definition.parse(raw, { lenient: true }) : raw;

	return isRecord(values) ? values : {};
}

function buildHostMethod(path: string, call: HostCaller): (...args: unknown[]) => unknown {
	if (!PLUGIN_WORKER_SUPPORTED_HOST_SURFACES.has(path)) {
		// A Promise where the SDK promises a plain value or a void registration
		// would be silently wrong; refuse the surface until it is bridged.
		return (): never => {
			throw pluginWorkerUnsupportedError(pluginId, path);
		};
	}

	return (...args: unknown[]): unknown => {
		const outcome = call(path, path === "http.fetch" ? bridgeableFetchArguments(args) : args);
		if (!PLUGIN_WORKER_SYNC_HOST_SURFACES.has(path)) return outcome;

		// A void registration cannot be awaited by plugin code. Its failure is
		// reported to the plugin log; during setup the adapter also fails the load.
		detach(reportRegistrationFailure(path, outcome));

		return undefined;
	};
}

/**
 * fetch arguments that can cross the bridge: the input as a URL string, and
 * an init whose members are cloneable. A Request object and an abort signal
 * are thread-bound and cannot cross, so they are refused instead of silently
 * losing their meaning; a Headers instance is normalized to its entries.
 */
function bridgeableFetchArguments(args: unknown[]): unknown[] {
	const [input, init] = args;
	let url: string | undefined;
	if (typeof input === "string") url = input;
	else if (input instanceof URL) url = input.href;
	if (url === undefined) throw pluginWorkerUnsupportedError(pluginId, "http.fetch Request input");
	if (init === undefined) return [url];
	if (isRecord(init) && init.signal !== undefined) throw pluginWorkerUnsupportedError(pluginId, "http.fetch signal");
	if (!isRecord(init) || !(init.headers instanceof Headers)) return [url, init];

	return [url, { ...init, headers: [...init.headers] }];
}

/** Owns the failure of a fire-and-forget registration: logged, never rethrown. */
async function reportRegistrationFailure(path: string, outcome: Promise<unknown>): Promise<void> {
	try {
		await outcome;
	} catch (error) {
		hostLogger.error(`Plugin host registration failed: ${path}`, error);
	}
}

function buildHostObject(prefix: string, entries: PluginWorkerHostDescription, call: HostCaller): Record<string, unknown> {
	const host: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(entries)) {
		host[key] = buildHostValue(`${prefix}${key}`, entry, call);
	}
	// The root stays a plain record (setup binds config onto it); every nested slot
	// refuses assignment: replacing a host method would silently do nothing here.
	if (prefix === "") return host;

	return new Proxy(host, {
		set: (_target, property) => {
			throw pluginWorkerUnsupportedError(pluginId, `${prefix}${String(property)}`);
		},
	});
}

function buildHostValue(path: string, entry: PluginWorkerHostEntry, call: HostCaller): unknown {
	switch (entry.kind) {
		case "method":
			return buildHostMethod(entry.path, call);
		case "object":
			return buildHostObject(`${path}.`, entry.entries, call);
		case "value":
			return entry.value;
		case "undefined":
			return undefined;
		case "logger":
			return hostLogger;
	}
}

/** Encodes one call's arguments, remembering the callbacks that call owns (registrations keep theirs). */
function encodeCallArguments(id: number, method: string, args: unknown[]): unknown[] {
	const owned: number[] = [];
	const keepsCallbacks = PLUGIN_WORKER_SYNC_HOST_SURFACES.has(method) || PLUGIN_WORKER_RETAINED_CALLBACK_SURFACES.has(method);
	encodingCallCallbacks = keepsCallbacks ? undefined : owned;
	try {
		const encoded = args.map((arg) => encodePluginWorkerValue(arg, transfer));
		if (owned.length > 0) callOwnedCallbacks.set(id, owned);

		return encoded;
	} finally {
		encodingCallCallbacks = undefined;
	}
}

/** Drops the callbacks a settled (or aborted) host call owned. */
function releaseCallCallbacks(id: number): void {
	const owned = callOwnedCallbacks.get(id);
	if (!owned) return;

	callOwnedCallbacks.delete(id);
	for (const callbackId of owned) callbacks.delete(callbackId);
}

/** Posts one correlated message and tracks its reply, settling instead of hanging when the port refuses it. */
function sendTracked(id: number, message: PluginWorkerEvent, parentId: number | undefined): Promise<unknown> {
	return new Promise<unknown>((resolve, reject) => {
		pendingInvokes.set(id, { resolve, reject, parentId });
		try {
			postToMain(message);
		} catch (error) {
			// The port refused the message (an uncloneable argument): settle instead of
			// waiting forever, and drop the callbacks the encode registered for it.
			pendingInvokes.delete(id);
			releaseCallCallbacks(id);
			reject(error);
		}
	});
}

/** Copies the callback's correlation ids onto the message, posts it and tracks its reply. */
function sendFromCallback<
	TMessage extends PluginWorkerEvent & { id: number; parentId?: number | undefined; contextId?: number | undefined },
>(message: TMessage, scope: PluginWorkerCallbackScope | undefined): Promise<unknown> {
	if (scope) {
		message.parentId = scope.callbackId;
		if (scope.contextId !== undefined) message.contextId = scope.contextId;
	}

	return sendTracked(message.id, message, scope?.callbackId);
}

/** The running callback and a fresh correlation id; undefined when that callback was already aborted. */
function beginInvoke(): { scope: PluginWorkerCallbackScope | undefined; id: number } | undefined {
	const scope = currentPluginWorkerCallbackScope();
	if (scope?.controller.signal.aborted) return undefined;

	const id = nextInvokeId;
	nextInvokeId += 1;

	return { scope, id };
}

/** Sends one host call and waits for the main thread's reply. */
function invokeHost(method: string, args: unknown[]): Promise<unknown> {
	const started = beginInvoke();
	if (!started) return Promise.reject(pluginWorkerAbortedError());

	return sendFromCallback({ type: "invoke", id: started.id, method, args: encodeCallArguments(started.id, method, args) }, started.scope);
}

/**
 * Calls a main-thread function the worker received by reference: the adapter
 * registered it under `callbackId` when it encoded this callback's arguments.
 */
function invokeHostCallback(callbackId: number, args: unknown[]): Promise<unknown> {
	const started = beginInvoke();
	if (!started) return Promise.reject(pluginWorkerAbortedError());

	return sendFromCallback(
		{ type: "host-callback", id: started.id, callbackId, args: encodeCallArguments(started.id, `host-callback:${callbackId}`, args) },
		started.scope,
	);
}

async function runSetup(message: PluginWorkerSetupMessage): Promise<void> {
	try {
		const plugin = requirePlugin();
		const host = buildHostObject("", message.host, invokeHost);
		const rawConfig: unknown = host.config;
		host.config = resolveHostConfig(plugin, rawConfig);
		// The host is assembled dynamically; the main thread's real host enforces
		// the contract, so dispatch goes through the untyped apply channel.
		const outcome: unknown = Reflect.apply(plugin.setup.bind(plugin), plugin, [host]);
		await outcome;
		postToMain({ type: "setup-complete" });
	} catch (error) {
		postToMain({ type: "setup-failed", error: serializePluginWorkerError(error) });
	}
}

function isCallbackArguments(value: unknown): value is unknown[] {
	return Array.isArray(value);
}

/** Freezes a callback payload like the SDK does in process: every handler shares one immutable view. */
function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
	if (value === null || typeof value !== "object" || seen.has(value)) return value;

	seen.add(value);
	Object.freeze(value);
	for (const key of Object.keys(value)) {
		const child: unknown = Reflect.get(value, key);
		deepFreeze(child, seen);
	}

	return value;
}

async function dispatchCallback(message: PluginWorkerCallbackMessage): Promise<void> {
	const handler = callbacks.get(message.handlerId);
	if (!handler) {
		// The callback was released (its host call settled) or never registered:
		// the plugin runtime no longer serves it.
		postToMain({
			type: "error",
			id: message.id,
			error: serializePluginWorkerError(pluginWorkerUnavailableError(pluginId)),
		});

		return;
	}

	const scope: PluginWorkerCallbackScope = {
		callbackId: message.id,
		contextId: message.contextId,
		controller: new AbortController(),
	};
	callbackScopes.set(message.id, scope);
	try {
		// The adapter sends the handler's argument list; decode it and apply it.
		const decoded = decodePluginWorkerValue(message.payload, transfer);
		const args = deepFreeze(isCallbackArguments(decoded) ? decoded : [decoded]);
		const value = await runInPluginWorkerCallbackScope(scope, () => handler(...args));
		postToMain({ type: "result", id: message.id, value: encodePluginWorkerValue(value, transfer) });
	} catch (error) {
		postToMain({ type: "error", id: message.id, error: serializePluginWorkerError(error) });
	} finally {
		callbackScopes.delete(message.id);
	}
}

function settleInvoke(message: PluginWorkerResultMessage | PluginWorkerErrorMessage): void {
	const pending = pendingInvokes.get(message.id);
	if (!pending) return;

	pendingInvokes.delete(message.id);
	releaseCallCallbacks(message.id);
	if (message.type === "result") {
		pending.resolve(restorePluginWorkerResponse(decodePluginWorkerValue(message.value, transfer)));

		return;
	}
	pending.reject(rehydratePluginWorkerError(message.error));
}

function abortCallback(id: number, error: PluginWorkerSerializedError | undefined): void {
	callbackScopes.get(id)?.controller.abort();
	const reason = error === undefined ? pluginWorkerAbortedError() : rehydratePluginWorkerError(error);
	for (const [invokeId, pending] of pendingInvokes) {
		if (pending.parentId !== id) continue;

		pendingInvokes.delete(invokeId);
		releaseCallCallbacks(invokeId);
		pending.reject(reason);
	}
}

async function runLifecycle(message: PluginWorkerLifecycleMessage): Promise<void> {
	try {
		const plugin = requirePlugin();
		switch (message.phase) {
			case "enable":
				await plugin.onEnable?.();

				break;
			case "disable":
				await plugin.onDisable?.();

				break;
			case "unload":
				await plugin.onUnload?.();
		}
		postToMain({ type: "lifecycle-complete", id: message.id });
	} catch (error) {
		postToMain({ type: "lifecycle-failed", id: message.id, error: serializePluginWorkerError(error) });
	}
}

function handleCommand(message: PluginWorkerCommand): void {
	switch (message.type) {
		case "init":
			detach(initialize(message));

			return;
		case "setup":
			detach(runSetup(message));

			return;
		case "callback":
			detach(dispatchCallback(message));

			return;
		case "result":
		case "error":
			settleInvoke(message);

			return;
		case "abort":
			abortCallback(message.id, message.error);

			return;
		case "lifecycle":
			detach(runLifecycle(message));

			return;
		case "log-level":
			enabledLogLevels = new Set(message.levels);

			return;
		case "stream":
			streams.handleMessage(message);
	}
}

globalThis.addEventListener("message", (event: MessageEvent<PluginWorkerCommand>) => {
	handleCommand(event.data);
});
