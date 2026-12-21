import { describe, expect, test } from "bun:test";
import { sep } from "node:path";

import { filterUnblockedPaths, isBlockedPath } from "./scan-blocked-paths.repository";

describe("blocked scan paths", () => {
	test("keeps every path when nothing is blocked", () => {
		expect(filterUnblockedPaths(["/media/a.mkv", "/media/b/c.mkv", "relative.mkv"], [])).toEqual([
			"/media/a.mkv",
			"/media/b/c.mkv",
			"relative.mkv",
		]);
	});

	test("blocks a blocked path itself and everything below it", () => {
		expect(
			filterUnblockedPaths(
				["/media/blocked", "/media/blocked/a.mkv", "/media/blocked/sub/b.mkv", "/media/keep.mkv", "/media/blocked.mkv", "/media/block"],
				["/media/blocked"],
			),
		).toEqual(["/media/keep.mkv", "/media/blocked.mkv", "/media/block"]);
	});

	test("reports a single descendant as blocked", () => {
		expect(isBlockedPath("/media/blocked/a.mkv", ["/media/blocked"])).toBe(true);
		expect(isBlockedPath("/media/keep.mkv", ["/media/blocked"])).toBe(false);
	});

	test("blocks descendants of nested blocked entries", () => {
		expect(
			filterUnblockedPaths(
				["/media/blocked/deep/file.mkv", "/media/other/file.mkv", "/other/file.mkv", "/media/keep.mkv"],
				["/media/blocked", "/media/blocked/deep", "/other"],
			),
		).toEqual(["/media/other/file.mkv", "/media/keep.mkv"]);
	});

	test("resolves parent traversal in a blocked entry without blocking the directory it resolves to", () => {
		expect(
			filterUnblockedPaths(
				["/secret", "/secret/file.mkv", "/media/secret/file.mkv", "/media/../secret/file.mkv", "/media/../secret"],
				["/media/../secret"],
			),
		).toEqual(["/secret", "/media/secret/file.mkv"]);
	});

	test("does not block a path that escapes the blocked directory through parent traversal", () => {
		expect(
			filterUnblockedPaths(
				["/media/blocked/../keep/file.mkv", "/media/blocked/./file.mkv", "/media/./blocked/file.mkv", "/media/blocked/file.mkv"],
				["/media/blocked"],
			),
		).toEqual(["/media/blocked/../keep/file.mkv"]);
	});

	test("blocks relative descendants and keeps absolute paths with the same segments", () => {
		expect(
			filterUnblockedPaths(
				["relative-blocked/file.mkv", "relative-blocked", "other/file.mkv", "/relative-blocked/file.mkv"],
				["relative-blocked"],
			),
		).toEqual(["other/file.mkv", "/relative-blocked/file.mkv"]);
	});

	test("blocks descendants of a parent-traversal-prefixed blocked entry", () => {
		expect(
			filterUnblockedPaths(
				["../outside-blocked/file.mkv", "../outside-blocked", "../other/file.mkv", "outside-blocked/file.mkv"],
				["../outside-blocked"],
			),
		).toEqual(["../other/file.mkv", "outside-blocked/file.mkv"]);
		expect(filterUnblockedPaths(["../outside/file", "a/../../outside/file", "../outside"], ["../outside"])).toEqual([]);
	});
});

describe("blocked scan path matching edge cases", () => {
	test("keeps the blocked path itself when the blocked entry carries a trailing separator, but blocks its contents", () => {
		expect(
			filterUnblockedPaths(
				["/media/blocked", "/media/blocked/", "/media/blocked/file.mkv", "/media/blocked/file.mkv/"],
				["/media/blocked/"],
			),
		).toEqual(["/media/blocked"]);
	});

	test("keeps a candidate that differs from a blocked path only by a trailing separator", () => {
		expect(filterUnblockedPaths(["/media/blocked/", "/media/blocked/file.mkv/", "/media/blocked/file.mkv"], ["/media/blocked"])).toEqual([
			"/media/blocked/",
		]);
	});

	test("matches blocked paths case-sensitively", () => {
		expect(filterUnblockedPaths(["/media/blocked/file.mkv", "/Media/Blocked/file.mkv", "/Media/Blocked"], ["/Media/Blocked"])).toEqual([
			"/media/blocked/file.mkv",
		]);
	});

	test("returns an empty list for an empty file list", () => {
		expect(filterUnblockedPaths([], ["/media"])).toEqual([]);
	});

	test("keeps nothing when every path is blocked", () => {
		expect(filterUnblockedPaths(["/media/a.mkv", "/media/b/c.mkv", "/media"], ["/media"])).toEqual([]);
	});

	test("normalizes duplicate separators in blocked and candidate paths", () => {
		expect(filterUnblockedPaths(["/media/blocked/file.mkv", "/media/other/file.mkv"], ["/media//blocked", "/media//other"])).toEqual([]);
	});

	test("matches a backslash path only where the host treats a backslash as a separator", () => {
		const candidate = String.raw`/media\other\file.mkv`;

		expect(filterUnblockedPaths([candidate], [String.raw`\media\other`])).toEqual(sep === "\\" ? [] : [candidate]);
	});

	test("blocks every path when the root is blocked", () => {
		expect(filterUnblockedPaths(["/anything/file.mkv", "/", "relative/file.mkv", ""], ["/"])).toEqual([]);
	});

	test("does not block a sibling that merely shares a string prefix", () => {
		expect(filterUnblockedPaths(["/media/blocked/file", "/media/block/file", "/media/block"], ["/media/block"])).toEqual([
			"/media/blocked/file",
		]);
	});

	test("resolves dot segments in blocked entries", () => {
		expect(
			filterUnblockedPaths(["/media/blocked/file.mkv", "/media/./blocked", "/media/./blocked/file.mkv"], ["/media/./blocked"]),
		).toEqual([]);
	});

	test("keeps a relative candidate that resolves onto an absolute blocked path itself", () => {
		expect(filterUnblockedPaths(["media/blocked/file.mkv", "/media/blocked/file.mkv"], ["/media/blocked"])).toEqual([
			"media/blocked/file.mkv",
		]);
	});
});
