import type { DatabaseType } from "@/integrations/drizzle-orm/database.types";
import { detach } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";

/** Builder methods that execute a statement — every one must run under the lock. */
const EXECUTION_METHODS: ReadonlySet<string> = new Set(["then", "catch", "finally", "execute", "run", "all", "get"]);

const isCallable = (value: unknown): value is (...args: unknown[]) => unknown => typeof value === "function";

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
	value !== null && (typeof value === "object" || typeof value === "function") && typeof Reflect.get(value, "then") === "function";

/** Client methods that start a write (or a raw statement) and must be queued. */
const QUEUED_METHODS: ReadonlySet<string> = new Set(["insert", "update", "delete", "run"]);

/** A FIFO write lock: synchronous claim when free, queued grant otherwise. */
export interface WriteLock {
	/** Claims synchronously when free and nobody waits; `null` means queue via `acquire`. */
	tryClaim: () => (() => void) | null;
	/**
	 * Takes the next slot in the queue. Callers MUST release. Rejects once the lock is closed.
	 * With a `signal`, an abort while waiting removes the waiter and rejects with
	 * `database.write_lock_aborted`; an abort after the grant has no effect — the
	 * owner must still release.
	 */
	acquire: (signal?: AbortSignal) => Promise<() => void>;
	/** Rejects every queued waiter and refuses later claims; called at shutdown so no writer waits on a dead lock. */
	close: () => void;
}

function shuttingDownError(): DomainError {
	return new DomainError("internal", "Database write lock is closing", { code: "database.shutting_down" });
}

function writeLockAbortedError(): DomainError {
	return new DomainError("internal", "Database write lock wait was aborted", { code: "database.write_lock_aborted" });
}

/**
 * The write lock as an explicit FIFO queue. Ownership transfers synchronously on
 * release (the oldest waiter is granted in place, the lock stays held), so a claim
 * made in the same tick can never overtake a waiter — statement order is exactly
 * the order writers arrived.
 */
export function createWriteLock(): WriteLock {
	let held = false;
	let closed = false;
	const waiters: Array<{ grant: () => void; fail: (error: unknown) => void }> = [];

	const makeRelease = (): (() => void) => {
		let released = false;

		return () => {
			if (released) return;
			released = true;

			const grantNext = waiters.shift();
			if (grantNext) grantNext.grant();
			else held = false;
		};
	};

	return {
		tryClaim: () => {
			if (closed || held || waiters.length > 0) return null;
			held = true;

			return makeRelease();
		},
		acquire: async (signal?: AbortSignal) => {
			if (signal?.aborted) throw writeLockAbortedError();
			if (closed) throw shuttingDownError();

			if (!held && waiters.length === 0) {
				held = true;

				return makeRelease();
			}

			await new Promise<void>((resolve, reject) => {
				// `settled` makes the abort↔grant race atomic: grant and abort both
				// run synchronously to completion, so whichever fires first wins and
				// the loser is a no-op (an aborted waiter is spliced out before the
				// release that would have granted it can run).
				let settled = false;
				const waiter = {
					grant: (): void => {
						settled = true;
						signal?.removeEventListener("abort", onAbort);
						resolve();
					},
					fail: (error: unknown): void => {
						settled = true;
						signal?.removeEventListener("abort", onAbort);
						reject(error);
					},
				};
				function onAbort(): void {
					if (settled) return;
					settled = true;

					const index = waiters.indexOf(waiter);
					if (index !== -1) waiters.splice(index, 1);
					reject(writeLockAbortedError());
				}
				signal?.addEventListener("abort", onAbort, { once: true });
				waiters.push(waiter);
			});

			return makeRelease();
		},
		close: () => {
			if (closed) return;
			closed = true;

			for (const waiter of waiters.splice(0)) waiter.fail(shuttingDownError());
		},
	};
}

/**
 * Client methods whose results are query builders bound to the transaction connection.
 * `$with` is deliberately absent: its CTE is a plain SQL fragment (like a column
 * or a `sql` template), not an executable builder — execution is guarded by the
 * outer builder (`with`/`select`/…) that consumes it, and wrapping the fragment
 * would break Drizzle's `instanceof` checks on it.
 */
const BUILDER_METHODS: ReadonlySet<string> = new Set(["insert", "update", "delete", "select", "selectDistinct", "$count", "with"]);

function transactionClosedError(): DomainError {
	return new DomainError("internal", "Database transaction is already closed", { code: "database.transaction_closed" });
}

/** One builder chain step's result: the same builder stays the same proxy, a new object builder is wrapped, anything else passes through. */
function wrapChainResult(result: unknown, target: object, receiver: unknown, wrap: (builder: object) => object): unknown {
	if (result === target) return receiver;
	if (result !== null && typeof result === "object") return wrap(result);

	return result;
}

type BuilderExecution = (value: (...args: unknown[]) => unknown, target: object, args: unknown[], property: string) => unknown;

/** A chainable builder proxy: execution methods go to `execute`, every other method's result is chain-wrapped. */
function createBuilderProxy(builder: object, execute: BuilderExecution): object {
	const wrap = (target: object): object =>
		new Proxy(target, {
			get(builderTarget, property, receiver) {
				const value: unknown = Reflect.get(builderTarget, property, receiver);
				if (!isCallable(value)) return value;

				return (...args: unknown[]): unknown => {
					if (typeof property === "string" && EXECUTION_METHODS.has(property)) return execute(value, builderTarget, args, property);

					return wrapChainResult(value.apply(builderTarget, args), builderTarget, receiver, wrap);
				};
			},
		});

	return wrap(builder);
}

/**
 * A client that delegates to `client` while `scope.open`, and to `fallback()`
 * once the scope closes. The delegate resolves when a method is called, so a
 * detached method switches too. Builders created on the transaction client
 * are wrapped as well: their chains delegate while the scope is open, but an
 * execution call (`then`/`execute`/…) after the scope closes fails fast —
 * the builder is bound to the transaction connection, so executing it would
 * write outside the transaction and outside the write queue.
 */
export function wrapClientByScope(client: DatabaseType, scope: { readonly open: boolean }, fallback: () => DatabaseType): DatabaseType {
	const wrapBuilder = (builder: object): object =>
		createBuilderProxy(builder, (value, target, args) => {
			if (!scope.open) throw transactionClosedError();

			return value.apply(target, args);
		});

	return new Proxy(client, {
		get: (target, property, receiver) => {
			const value: unknown = Reflect.get(target, property, receiver);
			if (typeof value !== "function") {
				const delegate: DatabaseType = scope.open ? target : fallback();
				const delegateValue: unknown = Reflect.get(delegate, property, receiver);

				return delegateValue;
			}

			return (...args: unknown[]): unknown => {
				const delegate: DatabaseType = scope.open ? target : fallback();
				const method: unknown = Reflect.get(delegate, property, receiver);
				if (!isCallable(method)) return method;

				const result: unknown = method.apply(delegate, args);
				if (delegate !== target) return result;
				if (typeof property === "string" && BUILDER_METHODS.has(property) && result !== null && typeof result === "object")
					return wrapBuilder(result);

				return result;
			};
		},
	});
}

/** The write lock the queued client delegates to. */
export interface WriteQueue {
	runWrite: <T>(write: () => Promise<T>) => Promise<T>;
	/**
	 * Claims the lock synchronously when it is free and nobody is waiting, returning the
	 * release; `null` when the write must queue through `runWrite` instead. The claim
	 * replaces the lock tail in the same tick, so queued writers keep their FIFO order.
	 */
	tryClaimWriteLock: () => (() => void) | null;
}

/**
 * Wraps the main drizzle client so standalone writes queue on the transaction
 * lock instead of busy-waiting inside SQLite while the transaction connection
 * holds the write lock — that stall froze the event loop and surfaced as
 * `database is locked`. Reads pass through untouched.
 *
 * Drizzle write builders are chainable thenables: `db.insert(t)` returns a
 * builder whose `.values()` yields a second builder, and the statement runs when
 * the chain is awaited (`then`) or a terminal (`run`/`all`/`get`/`execute`) is
 * called. Every chain step therefore returns a proxy and every execution path
 * runs inside the write lock, so no repository can bypass the queue.
 *
 * Fast path: when the lock is free, the statement executes synchronously under a
 * synchronous claim — bun:sqlite builders execute their SQL synchronously
 * anyway, so this only drops the promise + lock-chain hops `runWrite` would add.
 * The claim is held until the execution promise settles, and released before the
 * caller's continuation runs, so a queued writer never overtakes this statement
 * and a statement awaited next still finds the lock free. Anything that cannot
 * claim synchronously (a transaction or queued write is active) takes the full
 * `runWrite` path with its AsyncLocalStorage scope, exactly as before.
 */
export function createQueuedWriteClient(client: DatabaseType, queue: WriteQueue): DatabaseType {
	// True only while a fast-path statement executes synchronously: a write
	// re-entered from inside that execution already owns the lock and runs inline.
	let syncExecuting = false;

	const executeQueued = (value: (...args: unknown[]) => unknown, target: object, args: unknown[], property: string): unknown => {
		if (syncExecuting) {
			try {
				return Promise.resolve(value.apply(target, args));
			} catch (error) {
				return Promise.reject(error);
			}
		}

		const releaseLock = queue.tryClaimWriteLock();
		if (releaseLock === null) {
			return queue.runWrite(async () => {
				const execution: unknown = value.apply(target, args);

				return await execution;
			});
		}

		syncExecuting = true;
		let result: unknown;
		try {
			if (property === "then") {
				const [onFulfilled, onRejected] = args;
				// Release before delegating, so the caller's continuation finds the
				// lock free and its next write takes the fast path too.
				const releaseAndFulfill = (fulfilledValue: unknown): unknown => {
					releaseLock();

					return isCallable(onFulfilled) ? onFulfilled(fulfilledValue) : fulfilledValue;
				};
				const releaseAndReject = (reason: unknown): unknown => {
					releaseLock();
					if (isCallable(onRejected)) return onRejected(reason);

					throw reason;
				};
				result = value.apply(target, [releaseAndFulfill, releaseAndReject]);
			} else {
				result = value.apply(target, args);
			}
		} catch (error) {
			syncExecuting = false;
			releaseLock();

			return Promise.reject(error);
		}
		syncExecuting = false;

		if (!isThenable(result)) {
			releaseLock();

			return Promise.resolve(result);
		}
		if (property === "then") return result;

		const execution = Promise.resolve(result);
		// Attached before the caller can await, so the lock is released first and the
		// caller's next write still finds it free. The rejection stays the caller's.
		detach(
			(async () => {
				try {
					await execution;
				} catch {
					// The caller owns the rejection; the release below runs either way.
				} finally {
					releaseLock();
				}
			})(),
		);

		return execution;
	};

	const queueBuilder = (builder: object): object => createBuilderProxy(builder, executeQueued);

	return new Proxy(client, {
		get(target, property, receiver) {
			if (typeof property !== "string" || !QUEUED_METHODS.has(property)) {
				const value: unknown = Reflect.get(target, property, receiver);
				if (typeof value !== "function") return value;

				const bound: unknown = value.bind(target);

				return bound;
			}

			const original: unknown = Reflect.get(target, property, receiver);
			if (!isCallable(original)) return original;

			return (...args: unknown[]): unknown => {
				if (property === "run") {
					return executeQueued(original, target, args, "run");
				}

				const result: unknown = original.apply(target, args);
				if (result === null || typeof result !== "object") return result;

				return queueBuilder(result);
			};
		},
	});
}
