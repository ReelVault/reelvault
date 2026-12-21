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
	const waiters: Array<() => void> = [];

	// Grants freed slots to queued waiters in acquire order.
	const pump = (): void => {
		while (waiters.length > 0 && active < resolveMax()) {
			const waiter = waiters.shift();
			if (!waiter) return;

			active++;
			waiter();
		}
	};

	return {
		acquire(limit = resolveMax()) {
			// A raised maximum must not strand queued waiters until the next release.
			if (waiters.length > 0) pump();
			if (active < limit && waiters.length === 0) {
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
			if (waiters.length > 0) pump();
		},
	};
}

/** The one budget shared by every plugin handler body. */
export const pluginHandlerLimiter = createPluginHandlerLimiter(() => systemResourcesService.getIoConcurrency());
