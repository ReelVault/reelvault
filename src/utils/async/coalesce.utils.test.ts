import { describe, expect, test } from "bun:test";

import { createLeadingTrailingCoalescer } from "./coalesce.utils";

/** A timer the test fires by hand, so no assertion depends on the clock. */
function manualTimer() {
	const callbacks: Array<() => void> = [];

	return {
		setTimer: (callback: () => void) => {
			callbacks.push(callback);
		},
		fireNext: () => callbacks.shift()?.(),
	};
}

describe("createLeadingTrailingCoalescer", () => {
	test("flushes a lone call at once", () => {
		const flushed: string[][] = [];
		const timer = manualTimer();
		const notify = createLeadingTrailingCoalescer<string>((items) => flushed.push([...items]), 2_000, timer.setTimer);

		notify("a");

		expect(flushed).toEqual([["a"]]);
	});

	test("gathers a burst into one flush when the window closes, without repeats", () => {
		const flushed: string[][] = [];
		const timer = manualTimer();
		const notify = createLeadingTrailingCoalescer<string>((items) => flushed.push([...items]), 2_000, timer.setTimer);

		for (const item of ["a", "b", "b", "c", "a"]) notify(item);
		expect(flushed).toEqual([["a"]]);

		timer.fireNext();

		expect(flushed).toEqual([["a"], ["b", "c", "a"]]);
	});

	test("keeps the next window closed to repeats after a trailing flush, then reopens when a quiet window passes", () => {
		const flushed: string[][] = [];
		const timer = manualTimer();
		const notify = createLeadingTrailingCoalescer<string>((items) => flushed.push([...items]), 2_000, timer.setTimer);

		notify("a");
		notify("b");
		timer.fireNext();
		notify("c");
		expect(flushed).toEqual([["a"], ["b"]]);

		timer.fireNext();
		expect(flushed).toEqual([["a"], ["b"], ["c"]]);

		timer.fireNext();
		notify("d");
		expect(flushed).toEqual([["a"], ["b"], ["c"], ["d"]]);
	});
});
