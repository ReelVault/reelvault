import type { LogLevel } from "@reelvault/sdk/common/logger";
import { type ConfigDefinition, defineConfig, type PluginConfigShape, type PluginHost, type ReelVaultPlugin } from "@reelvault/sdk/plugin";

import { detach, detachCatching, PromiseTimeoutError, withTimeout } from "@/utils/async/promise.utils";
import { onLogLevelChange } from "@/utils/logging/logger.utils";

import {
	PLUGIN_WORKER_ABORTED_CALLBACK_RETENTION,
	PLUGIN_WORKER_CALL_TIMEOUT_MS,
	PLUGIN_WORKER_HOST_MAX_DEPTH,
	PLUGIN_WORKER_LOG_LEVELS,
	PLUGIN_WORKER_MAX_CONSECUTIVE_TIMEOUTS,
	PLUGIN_WORKER_SYNC_HOST_SURFACES,
	PLUGIN_WORKER_THREAD_PREFIX,
} from "./plugin-worker.constants";
import {
	pluginWorkerAbortedError,
	pluginWorkerCallbackReleasedError,
	pluginWorkerCrashedError,
	pluginWorkerTimeoutError,
	pluginWorkerUnavailableError,
	pluginWorkerUnsupportedError,
	rehydratePluginWorkerError,
	serializePluginWorkerError,
} from "./plugin-worker.errors";
import { PluginWorkerRequestContexts } from "./plugin-worker.store";
import { PluginWorkerStreamChannel } from "./plugin-worker.stream";
import type {
	PluginWorkerCallbackMessage,
	PluginWorkerEvent,
	PluginWorkerHostCallbackInvokeMessage,
	PluginWorkerHostDescription,
	PluginWorkerHostEntry,
	PluginWorkerInvokeMessage,
	PluginWorkerLifecyclePhase,
	PluginWorkerLogEntry,
	PluginWorkerMessage,
	PluginWorkerResultMessage,
} from "./plugin-worker.types";
import {
	decodePluginWorkerValue,
	encodePluginWorkerValue,
	isPlainRecord,
	type PluginWorkerValueTransfer,
	serializePluginWorkerResponse,
} from "./plugin-worker.utils";

/**
 * Main-thread half of the worker-per-plugin runtime.
 *
 * One adapter owns one Worker and one loaded plugin. The real `PluginHost`
 * stays here: host calls the plugin makes arrive as `invoke` messages and run
 * against it, and plugin functions main needs (event handlers) are referenced
 * by id and dispatched back as `callback` messages. Killing the worker (crash,
 * timeout, unload) fails every pending call and drops the plugin's module
 * graph with the isolate - the leak this runtime exists to remove.
 */

type AdapterPhase = "idle" | "loading" | "setup" | "ready" | "failed" | "disposed";

interface PendingCall {
	resolve: (value: unknown) => void;
	reject: (error: unknown) => void;
	timer: ReturnType<typeof setTimeout>;
	operation: string;
	kind: "callback" | "lifecycle";
}

interface Deferred {
	promise: Promise<void>;
	resolve: () => void;
	reject: (error: unknown) => void;
}

function deferred(): Deferred {
	const { promise, resolve, reject } = Promise.withResolvers<void>();

	return { promise, resolve, reject };
}

function isMethodBearingObject(value: unknown): value is Record<string, unknown> {
	if (!isPlainRecord(value)) return false;

	return Object.values(value).some((entry) => typeof entry === "function");
}

/**
 * The host surface the worker rebuilds as a proxy. Plain data (config,
 * capabilities, apiVersion) is carried as a value; slots holding methods are
 * walked so every method becomes one dotted path the worker can call.
 */
function describeHostEntry(path: string, value: unknown, depth: number): PluginWorkerHostEntry {
	if (depth === 0 && path === "logger") return { kind: "logger" };
	if (value === undefined) return { kind: "undefined" };
	if (typeof value === "function") return { kind: "method", path };
	if (depth < PLUGIN_WORKER_HOST_MAX_DEPTH && isMethodBearingObject(value)) {
		const entries: PluginWorkerHostDescription = {};
		for (const key of Object.keys(value)) {
			const child: unknown = Reflect.get(value, key);
			entries[key] = describeHostEntry(`${path}.${key}`, child, depth + 1);
		}

		return { kind: "object", entries };
	}

	return { kind: "value", value };
}

function describePluginWorkerHost(host: PluginHost): PluginWorkerHostDescription {
	const description: PluginWorkerHostDescription = {};
	for (const key of Object.keys(host)) {
		const value: unknown = Reflect.get(host, key);
		description[key] = describeHostEntry(key, value, 0);
	}

	return description;
}

function isObjectLike(value: unknown): value is object {
	return (typeof value === "object" && value !== null) || typeof value === "function";
}

/**
 * The host logger's own level check, when it exposes one (the server logger
 * and pino do); a custom logger gets every line, because nothing here can
 * decide what it would drop.
 */
function loggerLevelGate(logger: object): ((level: LogLevel) => boolean) | undefined {
	const probe: unknown = Reflect.get(logger, "isLevelEnabled");
	if (typeof probe !== "function") return undefined;

	return (level) => {
		const enabled: unknown = Reflect.apply(probe, logger, [level]);

		return Boolean(enabled);
	};
}

interface HostMethodPath {
	readonly parents: readonly string[];
	readonly name: string;
}

/**
 * Split host method paths, cached: the bridge calls each surface path on every
 * invocation, and a path is a stable dotted string. The map is capped because
 * a worker message names the path and must not grow it without bound.
 */
const HOST_METHOD_PATH_CACHE_LIMIT = 256;
const hostMethodPaths = new Map<string, HostMethodPath>();

function hostMethodPath(path: string): HostMethodPath {
	const cached = hostMethodPaths.get(path);
	if (cached) return cached;

	const segments = path.split(".");
	const name = segments.pop() ?? path;
	const resolved: HostMethodPath = { parents: segments, name };
	if (hostMethodPaths.size < HOST_METHOD_PATH_CACHE_LIMIT) hostMethodPaths.set(path, resolved);

	return resolved;
}

/** The real host method behind a dotted path, bound to the object that owns it. */
function resolveHostMethod(host: PluginHost, path: string, pluginId: string): { receiver: object; call: (args: unknown[]) => unknown } {
	const { parents, name } = hostMethodPath(path);
	let receiver: unknown = host;
	for (const segment of parents) {
		if (!isObjectLike(receiver)) throw pluginWorkerUnsupportedError(pluginId, path);
		receiver = Reflect.get(receiver, segment);
	}
	if (!isObjectLike(receiver)) throw pluginWorkerUnsupportedError(pluginId, path);

	const method: unknown = Reflect.get(receiver, name);
	if (typeof method !== "function") throw pluginWorkerUnsupportedError(pluginId, path);
	const owner = receiver;

	return {
		receiver: owner,
		call: (args) => {
			const result: unknown = Reflect.apply(method, owner, args);

			return result;
		},
	};
}

interface PluginWorkerAdapterOptions {
	pluginId: string;
	entryPath: string;
	/** Overrides the bridged-call deadline (tests need to reach it quickly). */
	callTimeoutMs?: number | undefined;
	/** Called once when the worker dies or is wedged: the owner disables/restarts the plugin. */
	onFailure?: ((error: Error) => void) | undefined;
}

export class PluginWorkerAdapter {
	readonly pluginId: string;
	private readonly entryPath: string;
	private readonly callTimeoutMs: number;
	private readonly onFailure: ((error: Error) => void) | undefined;
	private readonly worker: Worker;
	private readonly sendToWorker: Worker["postMessage"];
	private readonly streams: PluginWorkerStreamChannel;
	private readonly contexts = new PluginWorkerRequestContexts();
	private readonly pending = new Map<number, PendingCall>();
	private readonly abortedCallbacks = new Set<number>();
	private readonly queuedInvokes: PluginWorkerInvokeMessage[] = [];
	/** The stream half of a transfer: it captures the adapter, never one call, so it is built once. */
	private readonly sendStream: (stream: AsyncIterable<Uint8Array>) => number;
	private readonly receiveStream: (id: number) => AsyncIterable<Uint8Array> | undefined;
	/** A transfer for calls without a request context; shared because it holds no per-call state. */
	private transferWithoutContext: PluginWorkerValueTransfer | undefined;
	/** Functions the worker may call back by id (an operation's `next`, an analyzer context's logger methods). */
	private readonly hostCallbacks = new Map<number, (...args: unknown[]) => unknown>();
	/** Callback ids each pending main->worker call handed out, released when that call settles. */
	private readonly ownedHostCallbacks = new Map<number, number[]>();
	/** Collects the callback ids one argument list registers while it is being encoded. */
	private encodingHostCallbacks: number[] | undefined;
	private nextHostCallbackId = 1;
	private host: PluginHost | undefined;
	private phase: AdapterPhase = "idle";
	private nextCallbackId = 1;
	private loadOutcome: Deferred | undefined;
	private setupOutcome: Deferred | undefined;
	/** Detaches the adapter from runtime log level changes once the worker mirrors the host level. */
	private logLevelUnsubscribe: (() => void) | undefined;
	/** The plugin's config field specs, sent back at load; rebuilt into a definition for the admin and save paths. */
	private configFields: unknown;

	/** Callback timeouts in a row; a worker that keeps missing deadlines is restarted. */
	private consecutiveCallbackTimeouts = 0;

	constructor(options: PluginWorkerAdapterOptions) {
		this.pluginId = options.pluginId;
		this.entryPath = options.entryPath;
		this.callTimeoutMs = options.callTimeoutMs ?? PLUGIN_WORKER_CALL_TIMEOUT_MS;
		this.onFailure = options.onFailure;
		this.worker = new Worker(new URL("./plugin-worker.worker.ts", import.meta.url).href, {
			name: `${PLUGIN_WORKER_THREAD_PREFIX}${options.pluginId}`,
		});
		this.sendToWorker = this.worker.postMessage.bind(this.worker);
		this.streams = new PluginWorkerStreamChannel((message) => this.post(message));
		this.sendStream = (stream) => this.streams.sendStream(stream);
		this.receiveStream = (id) => this.streams.receiveStream(id);
		this.worker.addEventListener("message", (event: MessageEvent<PluginWorkerEvent>) => this.handleMessage(event.data));
		this.worker.addEventListener("error", (event: ErrorEvent) => this.onWorkerError(event));
		this.worker.addEventListener("close", () => this.onWorkerClose());
	}

	/** Starts the worker and imports the plugin from its stable package path. */
	async load(): Promise<void> {
		this.assertPhase("idle");
		this.phase = "loading";
		const outcome = deferred();
		this.loadOutcome = outcome;
		this.post({ type: "init", pluginId: this.pluginId, entryPath: this.entryPath });
		await outcome.promise;
	}

	/** Runs the plugin's setup against the host proxy; resolves after the setup barrier drained. */
	async setup(host: PluginHost): Promise<void> {
		this.assertPhase("loading");
		this.host = host;
		this.phase = "setup";
		this.syncLogLevels();
		const outcome = deferred();
		this.setupOutcome = outcome;
		this.post({ type: "setup", host: describePluginWorkerHost(host) });
		await outcome.promise;
	}

	/**
	 * Mirrors the host logger's accepted levels in the worker, so a disabled
	 * line costs nothing on the bridge. Runs when the host is handed over and on
	 * every runtime level change; a logger without a level check keeps every line.
	 * The worker applies a loosened level when it processes this message, so a
	 * line written in the window before that is dropped (tightening loses nothing).
	 */
	private syncLogLevels(): void {
		const logger = this.host?.logger;
		if (!logger) return;
		const gate = loggerLevelGate(logger);
		if (!gate) return;
		this.logLevelUnsubscribe ??= onLogLevelChange(() => this.syncLogLevels());
		this.post({ type: "log-level", levels: PLUGIN_WORKER_LOG_LEVELS.filter((level) => gate(level)) });
	}

	async enable(): Promise<void> {
		await this.callLifecycle("enable");
	}

	async disable(): Promise<void> {
		await this.callLifecycle("disable");
	}

	/** Runs the plugin's onUnload and kills the worker whatever that hook does. */
	async unload(): Promise<void> {
		try {
			await this.callLifecycle("unload");
		} finally {
			this.terminate();
		}
	}

	/**
	 * The plugin's config definition, rebuilt from the field specs its worker
	 * sent back: the admin form and the strict save validation read it on this
	 * thread, where the plugin's own parse() cannot run.
	 */
	getConfigDefinition(): ConfigDefinition | undefined {
		const fields = this.configFields;
		if (!isConfigFields(fields)) return undefined;

		return defineConfig(fields);
	}

	/** Kills the worker and fails every pending call; idempotent and never throws. */
	terminate(): void {
		this.shutdown(pluginWorkerUnavailableError(this.pluginId));
	}

	/**
	 * Runs one function the plugin registered (an event handler, a host
	 * updater). The signal aborts it: no host call of an aborted callback runs
	 * afterwards and the returned promise rejects with the abort reason.
	 */
	async invokeCallback(handlerId: number, args: unknown[], options: { signal?: AbortSignal } = {}): Promise<unknown> {
		if (this.phase === "disposed") throw pluginWorkerUnavailableError(this.pluginId);

		const signal = options.signal;
		const contextId = this.contexts.capture();
		try {
			const { id, outcome } = this.startCallback(handlerId, args, contextId);
			const onAbort = (): void => this.abortPending(id, signal?.reason);
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
			try {
				return await outcome;
			} finally {
				signal?.removeEventListener("abort", onAbort);
			}
		} finally {
			this.contexts.release(contextId);
		}
	}

	/** Posts one callback and tracks its reply; the payload is encoded before the entry exists, so a throw leaves nothing pending. */
	private startCallback(handlerId: number, args: unknown[], contextId: number | undefined): { id: number; outcome: Promise<unknown> } {
		const { payload, owned } = this.encodeCallbackArguments(args, contextId);
		const id = this.nextCallbackId;
		this.nextCallbackId += 1;
		const message: PluginWorkerCallbackMessage = { type: "callback", id, handlerId, payload };
		if (contextId !== undefined) message.contextId = contextId;
		try {
			// Posting before the reply entry exists is safe: a message is delivered
			// on a later turn, never during this synchronous block. A refused post
			// must not leave a pending entry (and its orphaned rejection) behind.
			this.post(message);
		} catch (error) {
			for (const callbackId of owned) this.hostCallbacks.delete(callbackId);
			throw error;
		}
		if (owned.length > 0) this.ownedHostCallbacks.set(id, owned);
		const outcome = this.registerPending(id, `callback ${handlerId}`, "callback");

		return { id, outcome };
	}

	/**
	 * Encodes one callback's arguments, registering the functions inside them
	 * (an operation's `next`, a logger method) so the worker can call them by
	 * id. A failed encode drops what it registered: no owner would release it.
	 */
	private encodeCallbackArguments(args: unknown[], contextId: number | undefined): { payload: unknown; owned: number[] } {
		const owned: number[] = [];
		this.encodingHostCallbacks = owned;
		try {
			return { payload: encodePluginWorkerValue(args, this.callbackArgumentTransfer(contextId)), owned };
		} catch (error) {
			for (const id of owned) this.hostCallbacks.delete(id);
			throw error;
		} finally {
			this.encodingHostCallbacks = undefined;
		}
	}

	private registerHostCallback(callback: (...args: unknown[]) => unknown): number {
		const owned = this.encodingHostCallbacks;
		// Only a main->worker callback argument owns the functions it hands over;
		// a function returned from a host method would have no owner to release it.
		if (!owned) throw new Error("This direction of the plugin worker bridge cannot carry a function");

		const id = this.nextHostCallbackId;
		this.nextHostCallbackId += 1;
		this.hostCallbacks.set(id, callback);
		owned.push(id);

		return id;
	}

	/**
	 * Drops the host callbacks one settled (or aborted) main->worker call handed
	 * out. Callbacks of a retained-callback surface (a registered analyzer) are
	 * deliberately never owned here: they stay callable until the worker is
	 * terminated, which bounds them by the worker's lifetime, not by one call.
	 */
	private releaseHostCallbacks(id: number): void {
		const owned = this.ownedHostCallbacks.get(id);
		if (!owned) return;

		this.ownedHostCallbacks.delete(id);
		for (const callbackId of owned) this.hostCallbacks.delete(callbackId);
	}

	private assertPhase(expected: AdapterPhase): void {
		if (this.phase === expected) return;

		throw pluginWorkerUnavailableError(this.pluginId);
	}

	private post(message: PluginWorkerMessage, transfer?: ArrayBuffer[]): void {
		if (this.phase === "disposed") return;

		if (transfer && transfer.length > 0) {
			this.sendToWorker(message, transfer);

			return;
		}
		this.sendToWorker(message);
	}

	/**
	 * The transfer for one direction of values: peer callbacks and streams
	 * resolve, but this side hands out no callback of its own - only a callback
	 * argument does (see {@link callbackArgumentTransfer}). Only the callback
	 * resolver captures the call's context, so the rest is shared.
	 */
	private transferFor(contextId?: number): PluginWorkerValueTransfer {
		if (contextId !== undefined) {
			return {
				registerStream: this.sendStream,
				resolveStream: this.receiveStream,
				resolveCallback:
					(id) =>
					(...args: unknown[]) =>
						this.invokeWorkerCallback(id, args, contextId),
			};
		}

		this.transferWithoutContext ??= {
			registerStream: this.sendStream,
			resolveStream: this.receiveStream,
			resolveCallback:
				(id) =>
				(...args: unknown[]) =>
					this.invokeWorkerCallback(id, args),
		};

		return this.transferWithoutContext;
	}

	/** The transfer for encoding one callback's arguments: the functions inside them are registered for the worker to call. */
	private callbackArgumentTransfer(contextId?: number): PluginWorkerValueTransfer {
		return { ...this.transferFor(contextId), registerCallback: (callback) => this.registerHostCallback(callback) };
	}

	/** Calls a plugin function from host code (e.g. a storage updater) and waits for its result. */
	private async invokeWorkerCallback(handlerId: number, args: unknown[], contextId?: number): Promise<unknown> {
		const { outcome } = this.startCallback(handlerId, args, contextId);

		return await outcome;
	}

	/** Runs one plugin lifecycle hook; a failed hook rejects with the error the plugin threw. */
	private async callLifecycle(phase: PluginWorkerLifecyclePhase): Promise<void> {
		if (this.phase === "disposed") throw pluginWorkerUnavailableError(this.pluginId);

		const id = this.nextCallbackId;
		this.nextCallbackId += 1;
		// Post before tracking (see startCallback): a refused post must not leave an orphaned entry.
		this.post({ type: "lifecycle", id, phase });
		await this.registerPending(id, `lifecycle ${phase}`, "lifecycle");
	}

	private registerPending(id: number, operation: string, kind: PendingCall["kind"]): Promise<unknown> {
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		const timer = setTimeout(() => this.onPendingTimeout(id), this.callTimeoutMs);
		timer.unref();
		this.pending.set(id, { resolve, reject, timer, operation, kind });

		return promise;
	}

	/**
	 * A bridged call that outlived its deadline is failed and aborted. A wedged
	 * lifecycle call kills the worker at once; a callback that keeps missing its
	 * deadline does too after a few in a row (the design's restart policy), so a
	 * handler stuck in a loop cannot keep an unusable isolate alive forever.
	 */
	private onPendingTimeout(id: number): void {
		const pending = this.pending.get(id);
		if (!pending) return;

		const error = pluginWorkerTimeoutError(this.pluginId, pending.operation, this.callTimeoutMs);
		this.abortPending(id, error);
		if (pending.kind === "lifecycle") {
			this.crash(error);

			return;
		}
		this.consecutiveCallbackTimeouts += 1;
		if (this.consecutiveCallbackTimeouts >= PLUGIN_WORKER_MAX_CONSECUTIVE_TIMEOUTS) this.crash(error);
	}

	/** Marks a callback aborted (late host calls under it are refused) and settles it. */
	private abortPending(id: number, reason: unknown): void {
		if (!this.pending.has(id)) return;

		const error = reason instanceof Error ? reason : pluginWorkerAbortedError();
		this.abortedCallbacks.add(id);
		this.pruneAbortedCallbacks();
		this.post({ type: "abort", id, error: serializePluginWorkerError(error) });
		this.rejectPending(id, error);
	}

	/** Bounded memory for a race window only: a late host call can arrive after its abort. */
	private pruneAbortedCallbacks(): void {
		if (this.abortedCallbacks.size <= PLUGIN_WORKER_ABORTED_CALLBACK_RETENTION) return;

		const oldest = this.abortedCallbacks.values().next();
		if (!oldest.done) this.abortedCallbacks.delete(oldest.value);
	}

	/** Removes a pending call and stops its deadline, if it is still outstanding. */
	private takePending(id: number): PendingCall | undefined {
		const pending = this.pending.get(id);
		if (!pending) return undefined;

		this.pending.delete(id);
		clearTimeout(pending.timer);
		this.releaseHostCallbacks(id);

		return pending;
	}

	private resolvePending(id: number, value?: unknown): void {
		const pending = this.takePending(id);
		if (pending?.kind === "callback") this.consecutiveCallbackTimeouts = 0;
		pending?.resolve(value);
	}

	private rejectPending(id: number, error: unknown): void {
		this.takePending(id)?.reject(error);
	}

	private rejectAll(error: Error): void {
		for (const [id, pending] of this.pending) {
			this.pending.delete(id);
			clearTimeout(pending.timer);
			this.releaseHostCallbacks(id);
			pending.reject(error);
		}
	}

	/** A worker that died or wedged: fail everything, then hand the error to the owner's recovery policy. */
	private crash(error: Error): void {
		if (this.phase === "disposed") return;

		this.shutdown(error);
		this.onFailure?.(error);
	}

	private shutdown(error: Error): void {
		if (this.phase === "disposed") return;

		this.phase = "disposed";
		this.worker.terminate();
		this.rejectAll(error);
		this.streams.close(error);
		this.queuedInvokes.length = 0;
		this.abortedCallbacks.clear();
		this.hostCallbacks.clear();
		this.ownedHostCallbacks.clear();
		this.host = undefined;
		this.logLevelUnsubscribe?.();
		this.logLevelUnsubscribe = undefined;
		this.loadOutcome?.reject(error);
		this.loadOutcome = undefined;
		this.setupOutcome?.reject(error);
		this.setupOutcome = undefined;
	}

	private onWorkerError(event: ErrorEvent): void {
		this.crash(pluginWorkerCrashedError(this.pluginId, event.message || undefined));
	}

	private onWorkerClose(): void {
		this.crash(pluginWorkerUnavailableError(this.pluginId));
	}

	private handleMessage(message: PluginWorkerEvent): void {
		switch (message.type) {
			case "loaded":
				this.configFields = message.configFields;
				this.loadOutcome?.resolve();
				this.loadOutcome = undefined;

				return;
			case "load-failed":
				this.loadOutcome?.reject(rehydratePluginWorkerError(message.error));
				this.loadOutcome = undefined;

				return;
			case "setup-complete":
				detach(this.completeSetup());

				return;
			case "setup-failed": {
				// A shutdown that already ran owns the phase; a late message must not revive it.
				if (this.phase === "disposed") return;

				this.phase = "failed";
				const outcome = this.setupOutcome;
				this.setupOutcome = undefined;
				outcome?.reject(rehydratePluginWorkerError(message.error));

				return;
			}
			case "invoke":
				detachCatching(this.handleInvoke(message), (error) => this.host?.logger.error("Plugin worker host call failed", error));

				return;
			case "host-callback":
				detachCatching(this.handleHostCallback(message), (error) => this.host?.logger.error("Plugin worker host callback failed", error));

				return;
			case "result":
				this.resolveWorkerResult(message);

				return;
			case "error":
				this.rejectPending(message.id, rehydratePluginWorkerError(message.error));

				return;
			case "log":
				for (const entry of message.entries) this.writeLog(entry);

				return;
			case "lifecycle-complete":
				this.resolvePending(message.id);

				return;
			case "lifecycle-failed":
				this.rejectPending(message.id, rehydratePluginWorkerError(message.error));

				return;
			case "stream":
				this.streams.handleMessage(message);
		}
	}

	/**
	 * Registration calls made during setup were held back; they run now, in
	 * order, before setup() reports success. A failed registration fails the
	 * load exactly like a synchronous throw in process.
	 */
	private async completeSetup(): Promise<void> {
		let failure: Error | undefined;
		while (failure === undefined && this.queuedInvokes.length > 0) {
			const invoke = this.queuedInvokes.shift();
			if (!invoke) continue;
			failure = await this.executeInvoke(invoke);
		}
		// A terminate during the flush owns the phase: never report ready afterwards.
		if (this.phase === "disposed") return;

		this.phase = "ready";
		const outcome = this.setupOutcome;
		this.setupOutcome = undefined;
		if (failure) {
			outcome?.reject(failure);
			this.terminate();

			return;
		}
		outcome?.resolve();
	}

	private async handleInvoke(message: PluginWorkerInvokeMessage): Promise<void> {
		if (this.phase === "setup" && PLUGIN_WORKER_SYNC_HOST_SURFACES.has(message.method)) {
			this.queuedInvokes.push(message);

			return;
		}
		await this.executeInvoke(message);
	}

	/** Runs one host call and answers the worker; the returned error lets the setup barrier fail the load. */
	private async executeInvoke(message: PluginWorkerInvokeMessage): Promise<Error | undefined> {
		return await this.runWithReply(
			{ id: message.id, operation: message.method, contextId: message.contextId, parentId: message.parentId },
			async () => await this.runHostMethod(message),
		);
	}

	/**
	 * Runs a main-thread function the worker called by reference (an
	 * operation's `next`, an analyzer context's logger method) and answers it
	 * through the same result/error envelopes a host call uses.
	 */
	private async handleHostCallback(message: PluginWorkerHostCallbackInvokeMessage): Promise<void> {
		await this.runWithReply(
			{ id: message.id, operation: `host callback ${message.callbackId}`, contextId: message.contextId, parentId: message.parentId },
			async () => {
				const callback = this.hostCallbacks.get(message.callbackId);
				if (!callback) throw pluginWorkerCallbackReleasedError(this.pluginId, message.callbackId);
				const args = message.args.map((arg) => decodePluginWorkerValue(arg, this.transferFor(message.contextId)));

				return await this.contexts.run(message.contextId, async () => await callback(...args));
			},
		);
	}

	/**
	 * One bridged call with its deadline and reply. A call under an aborted
	 * callback is refused before running; a timeout is reported as the bridge's
	 * timeout error, and any other failure keeps the error the host threw.
	 */
	private async runWithReply(
		call: { id: number; operation: string; contextId?: number | undefined; parentId?: number | undefined },
		run: () => Promise<unknown>,
	): Promise<Error | undefined> {
		if (call.parentId !== undefined && this.abortedCallbacks.has(call.parentId)) {
			const error = pluginWorkerAbortedError();
			this.post({ type: "error", id: call.id, error: serializePluginWorkerError(error) });

			return error;
		}

		try {
			const value = await withTimeout(run(), this.callTimeoutMs, `Plugin host call ${call.operation}`);
			await this.replyHostResult(call.id, value);

			return undefined;
		} catch (error) {
			let failure: unknown = error;
			if (error instanceof PromiseTimeoutError) {
				failure = pluginWorkerTimeoutError(this.pluginId, call.operation, this.callTimeoutMs);
			}
			this.post({ type: "error", id: call.id, error: serializePluginWorkerError(failure) });

			return failure instanceof Error ? failure : new Error(String(failure));
		}
	}

	private async runHostMethod(message: PluginWorkerInvokeMessage): Promise<unknown> {
		const host = this.host;
		if (!host) throw pluginWorkerUnavailableError(this.pluginId);

		const { call } = resolveHostMethod(host, message.method, this.pluginId);
		const args = message.args.map((arg) => decodePluginWorkerValue(arg, this.transferFor(message.contextId)));

		return await this.contexts.run(message.contextId, async () => await call(args));
	}

	/**
	 * Answers one bridged call with its value. A Response is not
	 * structured-cloneable and is carried as its status, headers and body
	 * bytes; the worker rebuilds an equivalent Response. The body buffer is
	 * fresh, so it is moved through the transfer list instead of cloned.
	 */
	private async replyHostResult(id: number, value: unknown): Promise<void> {
		try {
			let crossable = value;
			let transfer: ArrayBuffer[] | undefined;
			if (value instanceof Response) {
				const serialized = await serializePluginWorkerResponse(value);
				crossable = serialized.value;
				transfer = serialized.transfer;
			}
			this.post({ type: "result", id, value: encodePluginWorkerValue(crossable, this.transferFor()) }, transfer);
		} catch (error) {
			this.post({ type: "error", id, error: serializePluginWorkerError(error) });
		}
	}

	private resolveWorkerResult(message: PluginWorkerResultMessage): void {
		try {
			this.resolvePending(message.id, decodePluginWorkerValue(message.value, this.transferFor()));
		} catch (error) {
			this.rejectPending(message.id, error);
		}
	}

	private writeLog(entry: PluginWorkerLogEntry): void {
		const logger = this.host?.logger;
		if (!logger) return;

		const error = entry.error === undefined ? undefined : rehydratePluginWorkerError(entry.error);
		switch (entry.level) {
			case "trace":
				logger.trace(entry.message, entry.meta);

				return;
			case "debug":
				logger.debug(entry.message, entry.meta);

				return;
			case "info":
				logger.info(entry.message, entry.meta);

				return;
			case "warn":
				logger.warn(entry.message, entry.meta);

				return;
			case "error":
				logger.error(entry.message, error, entry.meta);

				return;
			case "fatal":
				logger.fatal(entry.message, error, entry.meta);
		}
	}
}

/** Field specs are plain data; anything else is refused rather than passed to defineConfig. */
function isConfigFields(value: unknown): value is PluginConfigShape {
	if (!isPlainRecord(value)) return false;

	return Object.values(value).every((field) => isPlainRecord(field) && typeof field.type === "string");
}

/** The `ReelVaultPlugin` the loader and registry see for a worker-hosted plugin. */
export function createPluginWorkerFacade(adapter: PluginWorkerAdapter): ReelVaultPlugin {
	const config = adapter.getConfigDefinition();

	return {
		...(config ? { config } : {}),
		setup: async (host) => await adapter.setup(host),
		onEnable: async () => await adapter.enable(),
		onDisable: async () => await adapter.disable(),
		onUnload: async () => await adapter.unload(),
	};
}
