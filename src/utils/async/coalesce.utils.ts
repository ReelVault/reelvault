/** Starts a timer that must not keep the process alive. */
export type SetTimer = (callback: () => void, delayMs: number) => void;

function unrefTimer(callback: () => void, delayMs: number): void {
	setTimeout(callback, delayMs).unref();
}

/**
 * Collapses a burst of notifications into one flush per window. The first call flushes at
 * once, so a single change is never delayed; calls that arrive while the window is open are
 * gathered and flushed together when it closes, and a gathered flush opens the next window.
 * A burst of N calls over T ms therefore costs about T / `windowMs` + 1 flushes instead of N.
 */
export function createLeadingTrailingCoalescer<T>(
	flush: (items: readonly T[]) => void,
	windowMs: number,
	setTimer: SetTimer = unrefTimer,
): (item: T) => void {
	let windowOpen = false;
	const gathered = new Set<T>();

	function closeWindow(): void {
		if (gathered.size === 0) {
			windowOpen = false;

			return;
		}

		const items = [...gathered];
		gathered.clear();
		flush(items);
		setTimer(closeWindow, windowMs);
	}

	return (item) => {
		if (windowOpen) {
			gathered.add(item);

			return;
		}

		windowOpen = true;
		flush([item]);
		setTimer(closeWindow, windowMs);
	};
}
