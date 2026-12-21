import { watch } from "node:fs/promises";
import { basename, dirname } from "node:path";

import { file } from "bun";

import { FS_STAT_TIMEOUT_MS } from "@/config/server/server.constants";
import { CancellationError } from "@/utils/async/cancellation.utils";
import { DomainError, isMissingFile } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

const logger = createLogger("PromiseUtils");

/** Thrown by `withTimeout` when the deadline elapses first. */
export class PromiseTimeoutError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PromiseTimeoutError";
	}
}

/**
 * Fire-and-forget for promises that cannot reject: the task handles its own
 * errors. Must never be used with a promise that may reject (an unhandled
 * rejection would crash the process) — wrap such tasks in a try/catch first.
 */
export function detach(_promise: Promise<unknown>): void {
	// Detached intentionally: errors are owned by the task itself.
}

/**
 * Detaches a promise that may reject. The handler owns the error, so the
 * detached task never becomes an unhandled rejection. Without a handler the
 * failure is swallowed — use it only where the work is genuinely best-effort.
 */
export function detachCatching(work: Promise<unknown>, onError?: (error: unknown) => void): void {
	detach(
		(async () => {
			try {
				await work;
			} catch (error) {
				onError?.(error);
			}
		})(),
	);
}

/**
 * Waits for a shared promise but lets each caller stop waiting on its own
 * abort. The shared promise itself is not bound to any caller's signal — a
 * follower's abort must not kill work another caller is still awaiting.
 */
export async function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal, message = "Operation aborted"): Promise<T> {
	if (!signal) return promise;

	if (signal.aborted) throw signal.reason ?? new Error(message);

	let onAbort: (() => void) | undefined;
	const abort = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(signal.reason ?? new Error(message));
		signal.addEventListener("abort", onAbort, { once: true });
	});

	try {
		return await Promise.race([promise, abort]);
	} finally {
		// A completed promise must not leave its listener on a long-lived
		// session signal — they would accumulate one per call and slow abort
		// dispatch.
		if (onAbort) signal.removeEventListener("abort", onAbort);
	}
}

export async function withTimeout<T>(promise: Promise<T>, ms: number, label?: string): Promise<Awaited<T>> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new PromiseTimeoutError(label ? `${label} exceeded ${ms}ms timeout` : "Timeout")), ms);
		timer.unref();
	});

	try {
		return await Promise.race([promise, timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * `withTimeout` for a handler result that may already be settled: only a
 * thenable is raced against the deadline, a plain value is returned as-is —
 * a synchronous handler pays neither the timer nor the race. Checking `then`
 * (not `instanceof Promise`) keeps foreign thenables on the raced path. A
 * synchronous throw never reaches this helper: the handler call is evaluated
 * first and keeps propagating into the caller's try/catch, exactly as before.
 */
export function withTimeoutIfThenable<T>(result: T, ms: number, label?: string): T | Promise<Awaited<T>> {
	if (!isThenable<Awaited<T>>(result)) return result;

	return withTimeout(Promise.resolve(result), ms, label);
}

function isThenable<AwaitedValue>(value: unknown): value is PromiseLike<AwaitedValue> {
	if ((typeof value !== "object" || value === null) && typeof value !== "function") return false;

	return typeof Reflect.get(value, "then") === "function";
}

export async function mapConcurrent<T, R>(
	items: readonly T[],
	concurrency: number | (() => number),
	mapper: (item: T, index: number) => Promise<R>,
	signal?: AbortSignal,
): Promise<R[]> {
	const resolvedConcurrency = typeof concurrency === "function" ? concurrency() : concurrency;
	if (!Number.isInteger(resolvedConcurrency) || resolvedConcurrency < 1)
		throw new DomainError("internal", "Concurrency must be a positive integer", { code: "concurrency.invalid" });

	if (items.length === 0) return [];

	const results = Array.from<R>({ length: items.length });

	// A single item would pay for a worker closure and a Promise.all around one call.
	if (items.length === 1) {
		if (signal?.aborted) throw signal.reason ?? new Error("Operation aborted");

		const item = items[0];
		if (item !== undefined) results[0] = await mapper(item, 0);

		return results;
	}

	let nextIndex = 0;
	// Boxed so concurrent workers can mutate it without a plain let narrowing to false.
	const failureState = { failed: false };
	const workers = Array.from({ length: Math.min(resolvedConcurrency, items.length) }, async () => {
		while (nextIndex < items.length) {
			if (failureState.failed) return;
			if (signal?.aborted) {
				failureState.failed = true;
				throw signal.reason ?? new Error("Operation aborted");
			}

			const index = nextIndex++;
			const item = items[index];
			try {
				if (item !== undefined) results[index] = await mapper(item, index);
			} catch (error) {
				// Promise.all keeps the first rejection; a sibling that fails
				// later only needs to stop the scheduling of new items.
				failureState.failed = true;
				throw error;
			}
		}
	});

	await Promise.all(workers);

	return results;
}

/**
 * Waits for a file to appear on disk using fs.watch (event-driven).
 * Falls back to non-blocking polling only if the watcher cannot be created.
 * Resolves when found, rejects with a RequestTimeoutError after timeoutMs,
 * or with the signal's reason when `signal` aborts.
 *
 * Watchers are shared per directory (ref-counted) — hls.js frequently
 * requests several missing segments of the same session directory at once,
 * and one watcher per call multiplied inotify handles. Polling is shared
 * the same way: one poller per directory probes the pending filename set
 * per tick at the shortest `pollMs` among its waiters, while deadlines
 * and aborts stay per waiter.
 */
export function waitForFile(filePath: string, timeoutMs = 10_000, pollMs = 200, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		let resolved = false;
		let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
		let releaseWatcher: (() => void) | null = null;
		let poller: DirPollerSubscription | null = null;

		function cleanup(): void {
			resolved = true;
			signal?.removeEventListener("abort", onAborted);
			releaseWatcher?.();
			releaseWatcher = null;
			poller?.release();
			poller = null;
			if (timeoutTimer) clearTimeout(timeoutTimer);
		}

		function onAborted(): void {
			if (resolved) return;

			cleanup();
			reject(signal?.reason ?? new Error(`Waiting for file aborted: ${filePath}`));
		}

		if (signal?.aborted) {
			onAborted();

			return;
		}

		signal?.addEventListener("abort", onAborted, { once: true });

		const onFound = () => {
			if (resolved) return;

			cleanup();
			resolve();
		};

		timeoutTimer = setTimeout(() => {
			if (!resolved) {
				cleanup();
				reject(new DomainError("timeout", `Timeout waiting for file: ${filePath}`, { code: "file.wait_timeout" }));
			}
		}, timeoutMs);
		timeoutTimer.unref();

		const targetName = basename(filePath);
		const directory = dirname(filePath);

		releaseWatcher = subscribeDirWatcher(directory, (filename) => {
			if (filename === targetName) {
				onFound();
			} else if (filename === null) {
				// Unknown filename (platform-dependent) — verify instead of assuming.
				poller?.probeNow();
			}
		});

		/**
		 * Polling is armed unconditionally as a safety net: fs.watch events are
		 * not reliably delivered on every runtime/filesystem combination (e.g.
		 * Bun on tmpfs never fires), which previously stalled the wait until the
		 * full timeout even though the file existed. The dir watcher stays armed
		 * as the fast path; polling only stats a missing file every `pollMs`.
		 */
		poller = subscribeDirPoller(directory, filePath, pollMs, onFound);

		// Re-check after subscribing — the file may have been created between
		// the initial exists() call and the watcher being armed.
		poller.probeNow();
	});
}

/**
 * How many times priority work may pass the oldest queued bulk waiter before
 * that bulk waiter takes the next free slot. Priority acquires exist for
 * interactive callers (a seek's packet probe, an upload's encode) that would
 * otherwise wait behind a whole queue of bulk work; without this bound a
 * steady stream of priority work could starve bulk ingest indefinitely.
 */
const MAX_PRIORITY_BYPASSES = 4;

interface SemaphoreWaiter {
	resolve: () => void;
	reject: (reason?: unknown) => void;
	signal?: AbortSignal | undefined;
	bypasses: number;
}

/** One FIFO lane of a semaphore queue; consumed slots are holes trimmed at the head. */
interface SemaphoreLane {
	waiters: Array<SemaphoreWaiter | undefined>;
	head: number;
}

function trimSemaphoreLane(lane: SemaphoreLane): void {
	if (lane.head === lane.waiters.length) {
		lane.waiters.length = 0;
		lane.head = 0;
	} else if (lane.head > 64) {
		// Trim consumed slots periodically instead of shifting (O(n)) per grant.
		lane.waiters.splice(0, lane.head);
		lane.head = 0;
	}
}

/** The oldest live waiter in the lane, without removing it. */
function peekSemaphoreLane(lane: SemaphoreLane): SemaphoreWaiter | undefined {
	while (lane.head < lane.waiters.length) {
		const waiter = lane.waiters[lane.head];
		if (waiter && !waiter.signal?.aborted) return waiter;

		lane.waiters[lane.head] = undefined;
		lane.head++;
	}

	return undefined;
}

function takeSemaphoreLane(lane: SemaphoreLane): SemaphoreWaiter | undefined {
	const waiter = peekSemaphoreLane(lane);
	if (!waiter) return undefined;

	lane.waiters[lane.head] = undefined;
	lane.head++;
	trimSemaphoreLane(lane);

	return waiter;
}

/**
 * The next waiter to grant across both lanes: priority first, except that the
 * oldest bulk waiter is granted once it has been bypassed
 * MAX_PRIORITY_BYPASSES times, so bulk work always progresses.
 */
function takeNextSemaphoreWaiter(bulk: SemaphoreLane, priority: SemaphoreLane): SemaphoreWaiter | undefined {
	const bulkWaiter = peekSemaphoreLane(bulk);
	const priorityWaiter = peekSemaphoreLane(priority);

	if (priorityWaiter && (!bulkWaiter || bulkWaiter.bypasses < MAX_PRIORITY_BYPASSES)) {
		if (bulkWaiter) bulkWaiter.bypasses++;

		return takeSemaphoreLane(priority);
	}

	if (bulkWaiter) return takeSemaphoreLane(bulk);

	return takeSemaphoreLane(priority);
}

/**
 * The reason an aborted wait settles with. A default `AbortError` (client disconnect, Bun's
 * "connection was closed") is expected cancellation flow, so it becomes a `CancellationError`;
 * a caller-supplied reason keeps its identity.
 */
function signalAbortReason(signal: AbortSignal): unknown {
	const reason: unknown = signal.reason;
	if (reason instanceof CancellationError) return reason;
	if (typeof reason === "object" && reason !== null && "name" in reason && reason.name === "AbortError") {
		return new CancellationError();
	}

	return reason ?? new Error("Operation aborted");
}

export function createSemaphore(maxConcurrency: number | (() => number)) {
	const getMax = () => (typeof maxConcurrency === "function" ? maxConcurrency() : maxConcurrency);
	let active = 0;
	const bulkLane: SemaphoreLane = { waiters: [], head: 0 };
	const priorityLane: SemaphoreLane = { waiters: [], head: 0 };

	/** Grants queued waiters while a slot is free, in lane order. */
	const pump = (): void => {
		const max = Math.max(1, getMax());
		while (active < max) {
			const waiter = takeNextSemaphoreWaiter(bulkLane, priorityLane);
			if (!waiter) break;

			active++;
			waiter.resolve();
		}
	};

	const release = (): void => {
		active--;
		pump();
	};

	const acquireWithPriority = async (signal: AbortSignal | undefined, priority: boolean): Promise<void> => {
		if (signal?.aborted) {
			throw signalAbortReason(signal);
		}

		// The dynamic max may have risen since the last release: drain queued
		// waiters first so a newcomer never barges ahead of them.
		pump();

		const max = Math.max(1, getMax());
		if (active < max) {
			active++;

			return;
		}

		return await new Promise<void>((resolve, reject) => {
			const lane = priority ? priorityLane : bulkLane;
			let onAbort: (() => void) | undefined;
			const waiter: SemaphoreWaiter = {
				resolve: () => {
					if (onAbort && signal) signal.removeEventListener("abort", onAbort);

					resolve();
				},
				reject,
				signal,
				bypasses: 0,
			};

			if (signal) {
				onAbort = () => {
					const index = lane.waiters.indexOf(waiter);
					if (index !== -1) {
						lane.waiters[index] = undefined;
						reject(signalAbortReason(signal));
					}
				};
				signal.addEventListener("abort", onAbort, { once: true });
			}

			lane.waiters.push(waiter);
		});
	};

	const acquire = (signal?: AbortSignal): Promise<void> => acquireWithPriority(signal, false);
	const acquirePriority = (signal?: AbortSignal): Promise<void> => acquireWithPriority(signal, true);

	const runWithPriority = async <T>(operation: () => Promise<T> | T, signal: AbortSignal | undefined, priority: boolean): Promise<T> => {
		await acquireWithPriority(signal, priority);
		try {
			if (signal?.aborted) {
				throw signalAbortReason(signal);
			}

			return await operation();
		} finally {
			release();
		}
	};

	const run = async <T>(operation: () => Promise<T> | T, signal?: AbortSignal): Promise<T> => runWithPriority(operation, signal, false);
	const runPriority = async <T>(operation: () => Promise<T> | T, signal?: AbortSignal): Promise<T> =>
		runWithPriority(operation, signal, true);

	return {
		acquire,
		acquirePriority,
		release,
		run,
		runPriority,
		get activeCount(): number {
			return active;
		},
	};
}

interface DirWatcherEntry {
	controller: AbortController;
	refs: number;
	listeners: Set<(filename: string | null) => void>;
}

const dirWatchers = new Map<string, DirWatcherEntry>();

/**
 * Shares a single fs.watch handle per directory across all concurrent waiters.
 * Multiple missing HLS segments of the same session previously armed one
 * watcher per request; the returned function releases the caller's reference
 * and tears the watcher down when the last waiter leaves. A failed watcher is
 * not reported to waiters: they poll the file on their own timer.
 */
function subscribeDirWatcher(directory: string, onEvent: (filename: string | null) => void): () => void {
	const entry = dirWatchers.get(directory) ?? startDirWatcher(directory);
	entry.refs++;
	entry.listeners.add(onEvent);

	return () => {
		entry.listeners.delete(onEvent);
		entry.refs--;
		if (entry.refs > 0) return;

		entry.controller.abort();
		if (dirWatchers.get(directory) === entry) dirWatchers.delete(directory);
	};
}

function startDirWatcher(directory: string): DirWatcherEntry {
	const entry: DirWatcherEntry = { controller: new AbortController(), refs: 0, listeners: new Set() };
	detach(
		(async () => {
			try {
				const watcher = watch(directory, { recursive: false, signal: entry.controller.signal });
				for await (const event of watcher) {
					for (const listener of entry.listeners) {
						listener(event.filename ?? null);
					}
				}
			} catch (error) {
				// Aborted by the last waiter releasing — nothing to do. A directory that vanished
				// (temp dir of an ended session) is expected; other failures leave the waiters to their polling.
				if (!entry.controller.signal.aborted) {
					if (isMissingFile(error)) logger.debug("Directory watcher target is gone — falling back to polling", { directory });
					else logger.warn("Directory watcher failed — falling back to polling", { directory });
				}
			} finally {
				if (dirWatchers.get(directory) === entry) dirWatchers.delete(directory);
			}
		})(),
	);
	dirWatchers.set(directory, entry);

	return entry;
}

interface DirPollerWaiter {
	filePath: string;
	pollMs: number;
	onFound: () => void;
}

interface DirPollerEntry {
	timer: ReturnType<typeof setInterval> | null;
	pollMs: number;
	waitersByFile: Map<string, Set<DirPollerWaiter>>;
	probing: Set<string>;
}

interface DirPollerSubscription {
	release: () => void;
	probeNow: () => void;
}

const dirPollers = new Map<string, DirPollerEntry>();

/**
 * Shares one interval per directory across all concurrent waiters, like
 * `subscribeDirWatcher`: each tick probes every pending filename once and
 * resolves all of that file's waiters. The tick runs at the shortest
 * `pollMs` among the waiters and re-arms when that minimum changes, so a
 * 25 ms playlist wait keeps its cadence beside slower waiters. The last
 * waiter to leave tears the interval down.
 */
function subscribeDirPoller(directory: string, filePath: string, pollMs: number, onFound: () => void): DirPollerSubscription {
	const entry: DirPollerEntry = dirPollers.get(directory) ?? { timer: null, pollMs, waitersByFile: new Map(), probing: new Set() };
	dirPollers.set(directory, entry);

	const waiter: DirPollerWaiter = { filePath, pollMs, onFound };
	const fileWaiters = entry.waitersByFile.get(filePath) ?? new Set<DirPollerWaiter>();
	fileWaiters.add(waiter);
	entry.waitersByFile.set(filePath, fileWaiters);

	if (entry.timer === null || pollMs < entry.pollMs) armDirPoller(entry, pollMs);

	let released = false;
	return {
		probeNow: () => {
			detach(probeDirPollerFile(entry, filePath));
		},
		release: () => {
			if (released) return;
			released = true;

			const remaining = entry.waitersByFile.get(filePath);
			remaining?.delete(waiter);
			if (remaining?.size === 0) entry.waitersByFile.delete(filePath);

			if (entry.waitersByFile.size > 0) {
				const minPollMs = minDirPollerPollMs(entry);
				if (minPollMs > entry.pollMs) armDirPoller(entry, minPollMs);

				return;
			}

			if (entry.timer) clearInterval(entry.timer);
			entry.timer = null;
			if (dirPollers.get(directory) === entry) dirPollers.delete(directory);
		},
	};
}

function armDirPoller(entry: DirPollerEntry, pollMs: number): void {
	if (entry.timer) clearInterval(entry.timer);
	entry.pollMs = pollMs;
	entry.timer = setInterval(() => {
		for (const filePath of entry.waitersByFile.keys()) {
			detach(probeDirPollerFile(entry, filePath));
		}
	}, pollMs);
	entry.timer.unref();
}

function minDirPollerPollMs(entry: DirPollerEntry): number {
	let minPollMs = Number.POSITIVE_INFINITY;
	for (const fileWaiters of entry.waitersByFile.values()) {
		for (const waiter of fileWaiters) {
			if (waiter.pollMs < minPollMs) minPollMs = waiter.pollMs;
		}
	}

	return minPollMs;
}

// One existence probe at a time per file: a dead mount would otherwise start
// a new stat on every tick and leave a growing pile of hung requests. The
// probe never rejects — a failure is a still-missing file, and a waiter
// resolved by a sibling's cleanup must not surface as an unhandled rejection.
async function probeDirPollerFile(entry: DirPollerEntry, filePath: string): Promise<void> {
	if (entry.probing.has(filePath)) return;
	entry.probing.add(filePath);

	try {
		if (await withTimeout(file(filePath).exists(), FS_STAT_TIMEOUT_MS, `exists ${filePath}`)) {
			const waiters = entry.waitersByFile.get(filePath);
			if (waiters) {
				// An onFound releases only its own waiter (the one being
				// visited), which Set iteration tolerates.
				for (const waiter of waiters) waiter.onFound();
			}
		}
	} catch {
		// still not found, or the storage did not answer within the deadline
	} finally {
		entry.probing.delete(filePath);
	}
}
