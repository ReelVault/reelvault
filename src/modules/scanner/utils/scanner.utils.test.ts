import { describe, expect, it } from "bun:test";
import { symlink, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";

import { registerStorageHealthPort } from "@/utils/storage/storage-health.ports";

import { useTempDir } from "../../../../tests/helpers/temp-dir.helper";
import { boundScanMaxDepth, filterPathsWithinRoots, isMassRemoval, rootPathRange, statChangedPath } from "./scanner.utils";

const tempDir = useTempDir("reelvault-scanner-utils-");

describe("boundScanMaxDepth", () => {
	it("clamps a configured depth into the bounded walk range", () => {
		expect(boundScanMaxDepth(0)).toBe(1);
		expect(boundScanMaxDepth(-5)).toBe(1);
		expect(boundScanMaxDepth(1000)).toBe(64);
		expect(boundScanMaxDepth(2.9)).toBe(2);
		expect(boundScanMaxDepth(Number.NaN)).toBe(10);
	});
});

describe("filterPathsWithinRoots", () => {
	it("keeps only paths inside the scanned roots and rejects a sibling folder that shares the name prefix", () => {
		expect(
			filterPathsWithinRoots(
				["/library/movies/one.mkv", "/library/shows/episode.mkv", "/library/movies-extra/other.mkv"],
				["/library/movies"],
			),
		).toEqual(["/library/movies/one.mkv"]);
	});
});

describe("rootPathRange", () => {
	it("bounds a root between its slash prefix and the sibling prefix above it", () => {
		expect(rootPathRange("/library/tv")).toEqual(sep === "/" ? { lowerBound: "/library/tv/", upperBound: "/library/tv0" } : undefined);
		expect(rootPathRange("/library/tv/")).toEqual(sep === "/" ? { lowerBound: "/library/tv/", upperBound: "/library/tv0" } : undefined);
		expect(rootPathRange("/")).toEqual(sep === "/" ? { lowerBound: "/", upperBound: "0" } : undefined);
	});
});

describe("isMassRemoval", () => {
	it("flags an empty scan over a non-empty library", () => {
		expect(isMassRemoval(500, 500, 0)).toBeTrue();
		expect(isMassRemoval(500, 120, 0)).toBeTrue();
	});

	it("flags removals covering at least half of the library", () => {
		expect(isMassRemoval(500, 250, 300)).toBeTrue();
		expect(isMassRemoval(10, 5, 6)).toBeTrue();
	});

	it("allows a small incremental removal and flags neither an empty library nor an empty candidate list", () => {
		expect(isMassRemoval(500, 12, 495)).toBeFalse();
		expect(isMassRemoval(0, 0, 0)).toBeFalse();
		expect(isMassRemoval(500, 0, 500)).toBeFalse();
	});
});

describe("statChangedPath", () => {
	it("reports a regular file as a file and a link to a file outside the library as no file", async () => {
		const outside = join(tempDir(), "outside.mp4");
		const regular = join(tempDir(), "movie.mp4");
		const link = join(tempDir(), "linked.mp4");
		await writeFile(outside, "outside");
		await writeFile(regular, "movie");
		await symlink(outside, link);

		expect(await statChangedPath(regular)).toMatchObject({ size: 5, isFile: true });
		expect(await statChangedPath(link)).toMatchObject({ size: 7, isFile: false });
		expect(await statChangedPath(join(tempDir(), "missing.mp4"))).toBeNull();
	});

	it("reports a dangling link as gone and a directory as a non-file", async () => {
		const dangling = join(tempDir(), "dangling.mp4");
		await symlink(join(tempDir(), "no-such-target.mp4"), dangling);

		expect(await statChangedPath(dangling)).toBeNull();
		expect(await statChangedPath(tempDir())).toMatchObject({ isFile: false });
	});

	it("raises storage.unavailable on a degraded root instead of reporting the path gone", async () => {
		const root = "/reelvault-no-such-mount";
		registerStorageHealthPort({
			getRootForPath: () => root,
			isRootDegraded: () => true,
			recordFailure: () => undefined,
			recordSuccess: () => undefined,
		});
		try {
			await expect(statChangedPath(join(root, "movie.mp4"))).rejects.toMatchObject({
				category: "internal",
				code: "storage.unavailable",
			});
		} finally {
			registerStorageHealthPort(undefined);
		}
	});
});
