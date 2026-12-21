import { AsyncLocalStorage } from "node:async_hooks";

import { detach } from "@/utils/async/promise.utils";

/** One title refresh scope: `all` is the full refresh and absorbs `images`. */
export type MetadataRefreshScope = "all" | "images";

type RefreshExecute<T> = (scope: MetadataRefreshScope) => Promise<T>;

interface ErasedWaiter {
	resolve(value: unknown): void;
	reject(error: unknown): void;
}

interface RefreshBatch {
	lane: string;
	scope: MetadataRefreshScope;
	execute: (scope: MetadataRefreshScope) => Promise<unknown>;
	waiters: ErasedWaiter[];
	started: boolean;
	primed: boolean;
}

class Deferred<T> {
	readonly promise: Promise<T>;
	private resolvePromise!: (value: T) => void;
	private rejectPromise!: (error: unknown) => void;

	constructor() {
		this.promise = new Promise<T>((resolve, reject) => {
			this.resolvePromise = resolve;
			this.rejectPromise = reject;
		});
	}

	resolve(value: T): void {
		this.resolvePromise(value);
	}

	reject(error: unknown): void {
		this.rejectPromise(error);
	}
}

function unionRefreshScope(left: MetadataRefreshScope, right: MetadataRefreshScope): MetadataRefreshScope {
	if (left === "all" || right === "all") return "all";

	return "images";
}

/**
 * Single-flight lease per title for metadata refreshes.
 *
 * Requests that arrive together (before the run starts) coalesce into one
 * run whose scope is the union of theirs. Requests that arrive while a run
 * is executing form a trailing batch instead of being dropped behind a
 * dedupe key, so a wider scope requested mid-run still refreshes after the
 * current run finishes. Runs for one title never overlap; different titles
 * proceed independently.
 *
 * Callers that share a result shape pass the same `lane` so their requests
 * may coalesce; the latest caller's execute wins for a coalesced batch.
 * Callers without a lane never coalesce — each gets its own serial run.
 *
 * `prime` records a request behind an already-queued worker job: the batch
 * waits parked until that job claims the lease through `request`, which
 * unions the primed (possibly wider) scope into the job's run. If a batch
 * is already running, the primed batch trails it and the drain picks it up.
 * A parked batch is not runnable on its own — another lane's request runs
 * while it stays waiting, and cancelling the job drops it via `unprime`.
 *
 * A `request` made from inside a run this coordinator started for the same
 * title executes inline — the caller already holds the lease.
 */
export class RefreshCoordinator {
	private readonly queues = new Map<string, RefreshBatch[]>();
	private readonly draining = new Set<string>();
	private readonly scheduled = new Set<string>();
	private readonly held = new AsyncLocalStorage<ReadonlySet<string>>();
	private uniqueLanes = 0;

	request<T>(metadataId: string, scope: MetadataRefreshScope, execute: RefreshExecute<T>, lane?: string): Promise<T> {
		if (this.held.getStore()?.has(metadataId)) return execute(scope);

		const queue = this.queueFor(metadataId);
		const laneKey = lane ?? this.nextLane();
		const batch = this.targetBatch(queue, laneKey) ?? this.appendBatch(queue, laneKey, scope, execute);
		batch.scope = unionRefreshScope(batch.scope, scope);
		batch.execute = execute;
		batch.primed = false;

		const waiter = new Deferred<T>();
		batch.waiters.push(waiter);
		this.schedule(metadataId);

		return waiter.promise;
	}

	prime(metadataId: string, scope: MetadataRefreshScope, execute: RefreshExecute<unknown>, lane: string): void {
		const queue = this.queueFor(metadataId);
		const batch = this.targetBatch(queue, lane) ?? this.appendBatch(queue, lane, scope, execute);
		batch.scope = unionRefreshScope(batch.scope, scope);
		batch.execute = execute;

		// Parked at the head with nobody to claim it yet: the queued worker
		// job claims (and un-parks) this batch when it runs. Behind a running
		// or already-scheduled batch the drain will reach it on its own.
		if (!(this.draining.has(metadataId) || this.scheduled.has(metadataId)) && queue[0] === batch) {
			batch.primed = true;

			return;
		}

		batch.primed = false;
		this.schedule(metadataId);
	}

	/**
	 * Drops the parked batch left behind by a queued job that will never run
	 * (cancelled or failed before claiming it), so a later request starts fresh
	 * instead of inheriting the abandoned scope or execute function.
	 */
	unprime(metadataId: string, lane: string): void {
		const queue = this.queues.get(metadataId);
		if (!queue) return;

		const remaining = queue.filter((batch) => !(batch.primed && !batch.started && batch.lane === lane));
		if (remaining.length === 0) this.queues.delete(metadataId);
		else if (remaining.length !== queue.length) this.queues.set(metadataId, remaining);
	}

	/** Drops every parked primed batch (bulk cancellation of the jobs that would claim them). */
	clearPrimed(): void {
		for (const [metadataId, queue] of this.queues) {
			const remaining = queue.filter((batch) => !batch.primed || batch.started);
			if (remaining.length === 0) this.queues.delete(metadataId);
			else if (remaining.length !== queue.length) this.queues.set(metadataId, remaining);
		}
	}

	private queueFor(metadataId: string): RefreshBatch[] {
		let queue = this.queues.get(metadataId);
		if (!queue) {
			queue = [];
			this.queues.set(metadataId, queue);
		}

		return queue;
	}

	private targetBatch(queue: RefreshBatch[], lane: string): RefreshBatch | undefined {
		// A primed batch may sit parked at the head while another lane's batch is running or
		// queued behind it; a matching request must claim that parked batch wherever it is.
		const primed = queue.find((batch) => batch.primed && !batch.started && batch.lane === lane);
		if (primed) return primed;

		const last = queue.at(-1);
		if (last && !last.started && last.lane === lane) return last;

		return undefined;
	}

	private appendBatch(queue: RefreshBatch[], lane: string, scope: MetadataRefreshScope, execute: RefreshExecute<unknown>): RefreshBatch {
		const batch: RefreshBatch = { lane, scope, execute, waiters: [], started: false, primed: false };
		queue.push(batch);

		return batch;
	}

	private nextLane(): string {
		this.uniqueLanes += 1;

		return `unique-${this.uniqueLanes}`;
	}

	private schedule(metadataId: string): void {
		if (this.draining.has(metadataId) || this.scheduled.has(metadataId)) return;

		this.scheduled.add(metadataId);
		queueMicrotask(() => {
			this.scheduled.delete(metadataId);
			detach(this.drain(metadataId));
		});
	}

	private async drain(metadataId: string): Promise<void> {
		if (this.draining.has(metadataId)) return;

		this.draining.add(metadataId);
		try {
			for (;;) {
				const queue = this.queues.get(metadataId);
				// A parked primed batch waits for its queued job to claim it through
				// request; other lanes run in the meantime instead of waking it up.
				const batch = queue?.find((candidate) => !candidate.primed);
				if (!(queue && batch)) break;

				batch.started = true;
				batch.primed = false;
				await this.runBatch(metadataId, batch);
				// unprime/clearPrimed may have replaced the stored array while the batch
				// ran: remove it from the live queue, never from the array captured before
				// the await, or the next iteration finds the batch again and runs it twice.
				const current = this.queues.get(metadataId);
				const index = current?.indexOf(batch) ?? -1;
				if (current && index !== -1) current.splice(index, 1);
			}
		} finally {
			this.draining.delete(metadataId);
			if (this.queues.get(metadataId)?.length === 0) this.queues.delete(metadataId);
		}
	}

	private async runBatch(metadataId: string, batch: RefreshBatch): Promise<void> {
		const held = new Set(this.held.getStore());
		held.add(metadataId);
		try {
			const result = await this.held.run(held, () => batch.execute(batch.scope));
			for (const waiter of batch.waiters) waiter.resolve(result);
		} catch (error) {
			for (const waiter of batch.waiters) waiter.reject(error);
		}
	}
}

/** The shared per-title lease every refresh entry point runs under. */
export const metadataRefreshCoordinator = new RefreshCoordinator();
