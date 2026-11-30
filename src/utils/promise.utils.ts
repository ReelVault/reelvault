import { watch } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { file } from "bun";
import { FS_STAT_TIMEOUT_MS } from "@/config/server/server.constants";
import { createLogger } from "@/utils/logger.utils";
import { timeoutSignal } from "./cancellation.utils";
import { DomainError } from "./domain.errors";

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

export interface RunBoundedOptions<T> {
	signal?: AbortSignal | undefined;
	timeoutMs: number;
	label: string;
	/** Receives the combined signal: the caller's cancellation and the deadline share one abort. */
	run: (signal: AbortSignal) => T | Promise<T>;
}

/**
 * Runs an operation with a deadline that also honours the caller's cancellation.
 * `run` sees one combined signal; the deadline rejects with `PromiseTimeoutError`
 * and the caller's reason is preserved verbatim. Listeners and the timer are
 * released on every outcome.
 */
export async function runBounded<T>({ signal, timeoutMs, label, run }: RunBoundedOptions<T>): Promise<T> {
	if (signal?.aborted) throw signal.reason ?? new Error(`${label} aborted`);

	const effective = timeoutSignal(timeoutMs, signal);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	const deadline = new Promise<never>((_resolve, reject) => {
		onAbort = () => {
			// The combined signal also aborts on the deadline; only a caller
			// abort carries a reason that must replace the timeout error.
			if (signal?.aborted) reject(signal.reason ?? new Error(`${label} aborted`));
		};
		effective.addEventListener("abort", onAbort, { once: true });
		timer = setTimeout(() => reject(new PromiseTimeoutError(`${label} exceeded ${timeoutMs}ms timeout`)), timeoutMs);
		timer.unref();
	});

	try {
		return await Promise.race([Promise.resolve().then(() => run(effective)), deadline]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		if (onAbort) effective.removeEventListener("abort", onAbort);
	}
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
	let nextIndex = 0;
	const workers = Array.from({ length: Math.min(resolvedConcurrency, items.length) }, async () => {
		while (nextIndex < items.length) {
			if (signal?.aborted) throw signal.reason ?? new Error("Operation aborted");

			const index = nextIndex++;
			const item = items[index];
			if (item !== undefined) results[index] = await mapper(item, index);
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
 * and one watcher per call multiplied inotify handles.
 */
export function waitForFile(filePath: string, timeoutMs = 10_000, pollMs = 200, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		let resolved = false;
		let pollTimer: ReturnType<typeof setInterval> | null = null;
		let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
		let releaseWatcher: (() => void) | null = null;

		function cleanup(): void {
			resolved = true;
			signal?.removeEventListener("abort", onAborted);
			releaseWatcher?.();
			releaseWatcher = null;
			if (pollTimer) clearInterval(pollTimer);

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

		// One existence probe at a time: a dead mount would otherwise start a new
		// stat on every 25 ms tick and leave a growing pile of hung requests.
		let probing = false;
		const checkExists = async (): Promise<void> => {
			if (resolved || probing) return;

			probing = true;
			try {
				if (await withTimeout(file(filePath).exists(), FS_STAT_TIMEOUT_MS, `exists ${filePath}`)) onFound();
			} catch {
				// still not found, or the storage did not answer within the deadline
			} finally {
				probing = false;
			}
		};

		function startPolling(): void {
			if (pollTimer) return;

			pollTimer = setInterval(() => {
				detach(checkExists());
			}, pollMs);
			pollTimer.unref();
		}

		/**
		 * Polling is armed unconditionally as a safety net: fs.watch events are
		 * not reliably delivered on every runtime/filesystem combination (e.g.
		 * Bun on tmpfs never fires), which previously stalled the wait until the
		 * full timeout even though the file existed. The dir watcher stays armed
		 * as the fast path; polling only stats a missing file every `pollMs`.
		 */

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
				detach(checkExists());
			}
		});

		startPolling();

		// Re-check after subscribing — the file may have been created between
		// the initial exists() call and the watcher being armed.
		detach(checkExists());
	});
}

export function createSemaphore(maxConcurrency: number | (() => number)) {
	const getMax = () => (typeof maxConcurrency === "function" ? maxConcurrency() : maxConcurrency);
	let active = 0;
	interface Waiter {
		resolve: () => void;
		reject: (reason?: unknown) => void;
		signal?: AbortSignal | undefined;
	}
	const queue: Array<Waiter | undefined> = [];
	let head = 0;

	const release = (): void => {
		active--;
		const max = Math.max(1, getMax());
		while (active < max && head < queue.length) {
			const next = queue[head];
			queue[head] = undefined;
			head++;
			if (next) {
				if (next.signal?.aborted) continue;

				active++;
				next.resolve();
			}
		}

		if (head === queue.length) {
			queue.length = 0;
			head = 0;
		} else if (head > 64) {
			// Trim consumed slots periodically instead of shifting (O(n)) per release.
			queue.splice(0, head);
			head = 0;
		}
	};

	const acquire = async (signal?: AbortSignal): Promise<void> => {
		if (signal?.aborted) {
			throw signal.reason ?? new Error("Operation aborted");
		}

		const max = Math.max(1, getMax());
		if (active < max) {
			active++;

			return;
		}

		return await new Promise<void>((resolve, reject) => {
			let onAbort: (() => void) | undefined;
			const waiter: Waiter = {
				resolve: () => {
					if (onAbort && signal) signal.removeEventListener("abort", onAbort);

					resolve();
				},
				reject,
				signal,
			};

			if (signal) {
				onAbort = () => {
					const index = queue.indexOf(waiter);
					if (index !== -1) {
						queue[index] = undefined;
						reject(signal.reason ?? new Error("Operation aborted"));
					}
				};
				signal.addEventListener("abort", onAbort, { once: true });
			}

			queue.push(waiter);
		});
	};

	const run = async <T>(operation: () => Promise<T> | T, signal?: AbortSignal): Promise<T> => {
		await acquire(signal);
		try {
			if (signal?.aborted) {
				throw signal.reason ?? new Error("Operation aborted");
			}

			return await operation();
		} finally {
			release();
		}
	};

	return {
		acquire,
		release,
		run,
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
			} catch {
				// Aborted by the last waiter releasing — nothing to do. Any other
				// failure (ENOENT, permission) leaves the waiters to their polling.
				if (!entry.controller.signal.aborted) logger.warn("Directory watcher failed — falling back to polling", { directory });
			} finally {
				if (dirWatchers.get(directory) === entry) dirWatchers.delete(directory);
			}
		})(),
	);
	dirWatchers.set(directory, entry);

	return entry;
}
