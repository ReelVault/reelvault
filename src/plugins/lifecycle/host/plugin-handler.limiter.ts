import { systemResourcesService } from "@/config/system-resources.service";

/**
 * One concurrency budget for every plugin handler body in the process (event
 * handlers, media analyzers). Each dispatch keeps its own io-concurrency pool,
 * but a detached dispatch must not open a fresh pool on top of the others:
 * without a shared ceiling, in-flight bodies = dispatches × pool. The ceiling
 * is the io-concurrency budget itself, so one dispatch alone keeps its full
 * bound and the total never exceeds what one dispatch was already allowed.
 */
interface PluginHandlerLimiter {
	/**
	 * Reserves a slot now, or waits for one; `undefined` means the slot is
	 * already held. `limit` is the caller's already-resolved io budget, so the
	 * fast path does not re-read the resource metrics per handler.
	 */
	acquire(limit?: number): Promise<void> | undefined;
	release(): void;
}

/**
 * Semaphore with a synchronous fast path: a free slot costs a counter check
 * instead of a promise, so synchronous handlers stay on the direct path.
 * Waiters are served in acquire order.
 */
function createPluginHandlerLimiter(maxConcurrency: number | (() => number)): PluginHandlerLimiter {
	const resolveMax = () => Math.max(1, typeof maxConcurrency === "function" ? maxConcurrency() : maxConcurrency);
	let active = 0;
	// FIFO queue with a moving head: granting advances `head` instead of
	// shifting the array, so draining q queued acquirers costs O(q) moves
	// instead of O(q^2). The consumed prefix is dropped once it dominates.
	const waiters: Array<() => void> = [];
	let head = 0;
	const hasWaiters = () => head < waiters.length;

	// Grants freed slots to queued waiters in acquire order.
	const pump = (): void => {
		while (hasWaiters() && active < resolveMax()) {
			const waiter = waiters[head];
			head++;
			if (!waiter) return;

			active++;
			waiter();
		}

		if (head === waiters.length) {
			waiters.length = 0;
			head = 0;
		} else if (head > waiters.length - head) {
			// More than half consumed: drop the served prefix. Every remaining
			// entry moves at most once per doubling of grants, so this stays
			// amortized O(1) per grant.
			waiters.splice(0, head);
			head = 0;
		}
	};

	return {
		acquire(limit = resolveMax()) {
			// A raised maximum must not strand queued waiters until the next release.
			if (hasWaiters()) pump();
			if (active < limit && !hasWaiters()) {
				active++;

				return;
			}

			return new Promise<void>((resolve) => {
				waiters.push(resolve);
			});
		},
		release() {
			active--;
			// Only a queued waiter needs the maximum re-read.
			if (hasWaiters()) pump();
		},
	};
}

/** The one budget shared by every plugin handler body. */
export const pluginHandlerLimiter = createPluginHandlerLimiter(() => systemResourcesService.getIoConcurrency());
