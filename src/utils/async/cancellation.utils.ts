export class CancellationError extends Error {
	constructor(message = "Worker item was cancelled") {
		super(message);
		this.name = "CancellationError";
	}
}

function cancellationError(signal: AbortSignal): CancellationError {
	return signal.reason instanceof CancellationError ? signal.reason : new CancellationError();
}

export function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw cancellationError(signal);
}

/** A signal that aborts after `ms`, or as soon as `parent` aborts, whichever comes first. */
export function timeoutSignal(ms: number, parent?: AbortSignal): AbortSignal {
	const timeout = AbortSignal.timeout(ms);

	return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

/** One signal that aborts when either input aborts — the shared form of `AbortSignal.any`. */
export function linkSignals(a: AbortSignal, b?: AbortSignal): AbortSignal {
	return b ? AbortSignal.any([a, b]) : a;
}

/** Waits `ms`, rejecting as soon as `signal` aborts. The timer never holds the event loop open. */
export function delay(ms: number, signal?: AbortSignal): Promise<void> {
	throwIfAborted(signal);
	if (!signal) {
		return new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, ms);
			timer.unref();
		});
	}

	const parent = signal;
	return new Promise<void>((resolve, reject) => {
		const handlers: { abort?: () => void } = {};
		const timer = setTimeout(() => {
			if (handlers.abort) parent.removeEventListener("abort", handlers.abort);
			resolve();
		}, ms);
		timer.unref();
		handlers.abort = () => {
			clearTimeout(timer);
			reject(cancellationError(parent));
		};
		parent.addEventListener("abort", handlers.abort, { once: true });
	});
}
