import { afterEach, describe, expect, setSystemTime, test } from "bun:test";

import { checkProperty, custom } from "../../../tests/helpers/property.helper";
import { isWatcherPathSuppressed, isWatcherPathSuppressedResolved, suppressWatcherPath } from "./watcher-write-suppression.utils";

afterEach(() => {
	setSystemTime();
});

describe("watcher write suppression", () => {
	test("suppresses only the written path and only until its deadline", () => {
		setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		suppressWatcherPath("/media/movies/movie.nfo", 20);

		expect(isWatcherPathSuppressed("/media/movies/movie.nfo")).toBeTrue();
		expect(isWatcherPathSuppressed("/media/movies/poster.jpg")).toBeFalse();

		setSystemTime(new Date("2026-01-01T00:00:00.021Z"));
		expect(isWatcherPathSuppressed("/media/movies/movie.nfo")).toBeFalse();
	});

	test("suppresses the resolved form of a written path until its deadline", () => {
		setSystemTime(new Date("2026-01-15T00:00:00.000Z"));
		suppressWatcherPath("/media/movies/resolved.nfo", 20);

		expect(isWatcherPathSuppressedResolved("/media/movies/resolved.nfo")).toBeTrue();
		expect(isWatcherPathSuppressedResolved("/media/movies/other-resolved.nfo")).toBeFalse();

		setSystemTime(new Date("2026-01-15T00:00:00.021Z"));
		expect(isWatcherPathSuppressedResolved("/media/movies/resolved.nfo")).toBeFalse();
	});

	test("drops the oldest suppression when more paths than the bound are written within one TTL", () => {
		setSystemTime(new Date("2026-02-01T00:00:00.000Z"));
		const oldest = "/media/scan/path-0";
		const newest = "/media/scan/path-10000";
		for (let index = 0; index <= 10_000; index++) suppressWatcherPath(`/media/scan/path-${index}`, 60_000);

		expect(isWatcherPathSuppressed(oldest)).toBeFalse();
		expect(isWatcherPathSuppressed(newest)).toBeTrue();
	});
});

test("a burst inside one TTL never keeps more than the bound of paths suppressed", () => {
	setSystemTime(new Date("2026-03-01T00:00:00.000Z"));

	checkProperty(
		custom((random) => ({ base: `/media/burst-${Math.floor(random() * 1_000_000)}`, extra: 1 + Math.floor(random() * 200) })),
		({ base, extra }) => {
			const total = 10_000 + extra;
			for (let index = 0; index < total; index++) suppressWatcherPath(`${base}/path-${index}`, 60_000);

			let live = 0;
			for (let index = 0; index < total; index++) {
				if (isWatcherPathSuppressed(`${base}/path-${index}`)) live++;
			}

			expect(live).toBe(10_000);
			expect(isWatcherPathSuppressed(`${base}/path-${total - 1}`)).toBeTrue();
		},
		{ runs: 3, seed: 0x53555050 },
	);
});

test("a suppression never outlives its deadline, however many writes follow", () => {
	setSystemTime(new Date("2026-04-01T00:00:00.000Z"));
	const path = "/media/movies/ttl.nfo";
	suppressWatcherPath(path, 1_000);
	for (let index = 0; index < 500; index++) suppressWatcherPath(`/media/movies/other-${index}.nfo`, 60_000);

	setSystemTime(new Date("2026-04-01T00:00:01.001Z"));
	expect(isWatcherPathSuppressed(path)).toBeFalse();
});
