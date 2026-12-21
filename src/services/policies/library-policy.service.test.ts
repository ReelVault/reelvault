import { afterEach, describe, expect, test } from "bun:test";

import { systemSettingsStore } from "@/config/system-settings.store";
import type { LibraryPathPolicies } from "@/repositories/libraries/reads.reader";

import { insertLibraries, insertLibraryPaths } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import {
	artworkPolicyForPath,
	nfoCaseInsensitiveForPath,
	nfoLookupDepthForPath,
	recognitionStrategyForPath,
	resolveDownloadsPolicy,
	resolveRecognitionStrategy,
	scanIgnorePatternsForPath,
	scanMaxDepthForPath,
} from "./library-policy.service";

const db = useTestDatabase();

afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
});

describe("artworkPolicyForPath", () => {
	test("a path-level none policy wins over a library-level download policy", () => {
		const entries = [
			{
				id: "p1",
				libraryId: "l1",
				path: "/media",
				isActive: true,
				artworkPolicy: "none" as const,
				libraryArtworkPolicy: "download" as const,
			},
		];

		expect(artworkPolicyForPath(entries, "/media/show/e1.mkv")).toBe("none");
	});

	test("a library-level local_only policy applies when the path policy is unset", () => {
		const entries = [{ id: "p1", libraryId: "l1", path: "/media", isActive: true, libraryArtworkPolicy: "local_only" as const }];

		expect(artworkPolicyForPath(entries, "/media/show/e1.mkv")).toBe("local_only");
	});

	test("an explicit path-level inherit is a value and falls back to download instead of the library policy", () => {
		const entries = [
			{
				id: "p1",
				libraryId: "l1",
				path: "/media",
				isActive: true,
				artworkPolicy: "inherit" as const,
				libraryArtworkPolicy: "none" as const,
			},
		];

		expect(artworkPolicyForPath(entries, "/media/show/e1.mkv")).toBe("download");
	});

	test("inherit at both levels and an unmatched path both fall back to download", () => {
		const entries = [
			{
				id: "p1",
				libraryId: "l1",
				path: "/media",
				isActive: true,
				artworkPolicy: "inherit" as const,
				libraryArtworkPolicy: "inherit" as const,
			},
		];

		expect(artworkPolicyForPath(entries, "/media/show/e1.mkv")).toBe("download");
		expect(artworkPolicyForPath(entries, "/elsewhere/e1.mkv")).toBe("download");
		expect(artworkPolicyForPath([], "/media/show/e1.mkv")).toBe("download");
	});

	test("the longest matching library path wins", () => {
		const entries = [
			{ id: "p1", libraryId: "l1", path: "/media", isActive: true, artworkPolicy: "download" as const },
			{ id: "p2", libraryId: "l2", path: "/media/tv", isActive: true, artworkPolicy: "none" as const },
		];

		expect(artworkPolicyForPath(entries, "/media/tv/show/e1.mkv")).toBe("none");
		expect(artworkPolicyForPath(entries, "/media/movie.mkv")).toBe("download");
	});

	test("the longest root with an unset path policy falls back to its own library policy, not a shorter root's path policy", () => {
		const entries = [
			{ id: "p1", libraryId: "l1", path: "/media", isActive: true, artworkPolicy: "download" as const },
			{
				id: "p2",
				libraryId: "l2",
				path: "/media/tv",
				isActive: true,
				artworkPolicy: null,
				libraryArtworkPolicy: "local_only" as const,
			},
		];

		expect(artworkPolicyForPath(entries, "/media/tv/show/e1.mkv")).toBe("local_only");
		expect(artworkPolicyForPath(entries, "/media/movie.mkv")).toBe("download");
	});
});

describe("nfoLookupDepthForPath", () => {
	test("a path-level depth wins over a library-level depth", () => {
		const entries = [{ id: "p1", libraryId: "l1", path: "/media", isActive: true, nfoLookupDepth: 2, libraryNfoLookupDepth: 5 }];

		expect(nfoLookupDepthForPath(entries, "/media/show/season/e1.mkv")).toBe(2);
	});

	test("a library-level depth applies when the path depth is unset", () => {
		const entries = [{ id: "p1", libraryId: "l1", path: "/media", isActive: true, nfoLookupDepth: null, libraryNfoLookupDepth: 4 }];

		expect(nfoLookupDepthForPath(entries, "/media/show/season/e1.mkv")).toBe(4);
	});

	test("the longest matching library path wins", () => {
		const entries = [
			{ id: "p1", libraryId: "l1", path: "/media", isActive: true, nfoLookupDepth: 7 },
			{ id: "p2", libraryId: "l2", path: "/media/tv", isActive: true, nfoLookupDepth: 1 },
		];

		expect(nfoLookupDepthForPath(entries, "/media/tv/show/season/e1.mkv")).toBe(1);
		expect(nfoLookupDepthForPath(entries, "/media/film/movie.mkv")).toBe(7);
	});

	test("an unset depth at both levels and an unmatched path fall back to 3", () => {
		const entries = [{ id: "p1", libraryId: "l1", path: "/media", isActive: true, nfoLookupDepth: null, libraryNfoLookupDepth: null }];

		expect(nfoLookupDepthForPath(entries, "/media/show/season/e1.mkv")).toBe(3);
		expect(nfoLookupDepthForPath(entries, "/elsewhere/e1.mkv")).toBe(3);
		expect(nfoLookupDepthForPath([], "/media/show/season/e1.mkv")).toBe(3);
	});

	test("a path-level depth of 0 is returned as 0 for the locator to clamp", () => {
		const entries = [{ id: "p1", libraryId: "l1", path: "/media", isActive: true, nfoLookupDepth: 0 }];

		expect(nfoLookupDepthForPath(entries, "/media/show/season/e1.mkv")).toBe(0);
	});
});

describe("nfoCaseInsensitiveForPath", () => {
	test("a path-level true wins over a library-level false", () => {
		const entries = [
			{ id: "p1", libraryId: "l1", path: "/media", isActive: true, nfoCaseInsensitive: true, libraryNfoCaseInsensitive: false },
		];

		expect(nfoCaseInsensitiveForPath(entries, "/media/film/movie.mkv")).toBe(true);
	});

	test("a library-level true applies when the path value is unset", () => {
		const entries = [
			{ id: "p1", libraryId: "l1", path: "/media", isActive: true, nfoCaseInsensitive: null, libraryNfoCaseInsensitive: true },
		];

		expect(nfoCaseInsensitiveForPath(entries, "/media/film/movie.mkv")).toBe(true);
	});

	test("a path-level false wins over a library-level true", () => {
		const entries = [
			{ id: "p1", libraryId: "l1", path: "/media", isActive: true, nfoCaseInsensitive: false, libraryNfoCaseInsensitive: true },
		];

		expect(nfoCaseInsensitiveForPath(entries, "/media/film/movie.mkv")).toBe(false);
	});
});

describe("recognitionStrategyForPath", () => {
	test("a path-level movies_first strategy wins over a library-level auto strategy", () => {
		const entries = [
			{
				id: "p1",
				libraryId: "l1",
				path: "/media",
				isActive: true,
				recognitionStrategy: "movies_first" as const,
				libraryRecognitionStrategy: "auto" as const,
			},
		];

		expect(recognitionStrategyForPath(entries, "/media/Series/Show/S01E01.mkv")).toBe("movies_first");
	});

	test("a library-level name_only strategy applies when the path strategy is unset", () => {
		const entries = [{ id: "p1", libraryId: "l1", path: "/media", isActive: true, libraryRecognitionStrategy: "name_only" as const }];

		expect(recognitionStrategyForPath(entries, "/media/Series/Show/S01E01.mkv")).toBe("name_only");
	});

	test("an explicit path-level inherit falls back to auto instead of the library strategy", () => {
		const entries = [
			{
				id: "p1",
				libraryId: "l1",
				path: "/media",
				isActive: true,
				recognitionStrategy: "inherit" as const,
				libraryRecognitionStrategy: "name_only" as const,
			},
		];

		expect(recognitionStrategyForPath(entries, "/media/Series/Show/S01E01.mkv")).toBe("auto");
	});

	test("inherit at both levels, an unmatched path and no entries all fall back to auto", () => {
		const entries = [
			{
				id: "p1",
				libraryId: "l1",
				path: "/media",
				isActive: true,
				recognitionStrategy: "inherit" as const,
				libraryRecognitionStrategy: "inherit" as const,
			},
		];

		expect(recognitionStrategyForPath(entries, "/media/Series/Show/S01E01.mkv")).toBe("auto");
		expect(recognitionStrategyForPath(entries, "/elsewhere/S01E01.mkv")).toBe("auto");
		expect(recognitionStrategyForPath([], "/media/Series/Show/S01E01.mkv")).toBe("auto");
	});

	test("the longest matching library path wins across nested roots", () => {
		const entries = [
			{ id: "p1", libraryId: "l1", path: "/media", isActive: true, recognitionStrategy: "auto" as const },
			{ id: "p2", libraryId: "l2", path: "/media/tv", isActive: true, recognitionStrategy: "name_only" as const },
		];

		expect(recognitionStrategyForPath(entries, "/media/tv/Series/Show/S01E01.mkv")).toBe("name_only");
		expect(recognitionStrategyForPath(entries, "/media/Series/Show/S01E01.mkv")).toBe("auto");
	});
});

describe("resolveRecognitionStrategy", () => {
	test("reads the strategy of the seeded active path when no entries are threaded", async () => {
		await insertLibraries(db.client(), { id: "lib-1", name: "Movies", type: "movies", recognitionStrategy: null });
		await insertLibraryPaths(db.client(), {
			id: "path-1",
			libraryId: "lib-1",
			stableKey: "stable-1",
			path: "/media",
			isActive: true,
			recognitionStrategy: "name_only",
		});

		await expect(resolveRecognitionStrategy("/media/Series/Show/S01E01.mkv")).resolves.toBe("name_only");
	});

	test("ignores a disabled path when no entries are threaded", async () => {
		await insertLibraries(db.client(), { id: "lib-1", name: "Movies", type: "movies", recognitionStrategy: null });
		await insertLibraryPaths(db.client(), {
			id: "path-1",
			libraryId: "lib-1",
			stableKey: "stable-1",
			path: "/media",
			isActive: false,
			recognitionStrategy: "name_only",
		});

		await expect(resolveRecognitionStrategy("/media/Series/Show/S01E01.mkv")).resolves.toBe("auto");
	});
});

describe("pick identity", () => {
	test("the same entries array reuses its resolution while a new array resolves the longer root", () => {
		const entries: LibraryPathPolicies[] = [{ id: "p1", libraryId: "l1", path: "/media", isActive: true, artworkPolicy: "none" }];

		expect(artworkPolicyForPath(entries, "/media/tv/episode.mkv")).toBe("none");

		entries.push({ id: "p2", libraryId: "l2", path: "/media/tv", isActive: true, artworkPolicy: "local_only" });

		expect(artworkPolicyForPath(entries, "/media/tv/episode.mkv")).toBe("none");
		expect(artworkPolicyForPath([...entries], "/media/tv/episode.mkv")).toBe("local_only");
	});
});

describe("scan policy picks", () => {
	test("scan patterns and depth follow the longest matching root, then the server patterns and depth 10", () => {
		systemSettingsStore.setRuntimeValue("scanning.ignorePatterns", ["server-a", "server-b"]);
		const entries: LibraryPathPolicies[] = [
			{ id: "p1", libraryId: "l1", path: "/media", isActive: true, scanIgnorePatterns: "a.mkv, b.mkv\n\n c.mkv ", scanMaxDepth: 4 },
			{
				id: "p2",
				libraryId: "l2",
				path: "/media/tv",
				isActive: true,
				scanIgnorePatterns: null,
				libraryScanIgnorePatterns: "!defaults\nextra.mkv",
				scanMaxDepth: null,
				libraryScanMaxDepth: 2,
			},
			{ id: "p3", libraryId: "l3", path: "/media/radio", isActive: true, scanIgnorePatterns: "", libraryScanIgnorePatterns: "ignored.mkv" },
		];

		expect(scanIgnorePatternsForPath(entries, "/media/movie.mkv")).toEqual(["a.mkv", "b.mkv", "c.mkv"]);
		expect(scanMaxDepthForPath(entries, "/media/movie.mkv")).toBe(4);
		expect(scanIgnorePatternsForPath(entries, "/media/tv/episode.mkv")).toEqual(["!defaults", "extra.mkv"]);
		expect(scanMaxDepthForPath(entries, "/media/tv/episode.mkv")).toBe(2);
		expect(scanIgnorePatternsForPath(entries, "/media/radio/show.mkv")).toEqual([]);
		expect(scanIgnorePatternsForPath(entries, "/elsewhere/movie.mkv")).toEqual(["server-a", "server-b"]);
		expect(scanMaxDepthForPath(entries, "/elsewhere/movie.mkv")).toBe(10);
		expect(scanIgnorePatternsForPath([], "/media/movie.mkv")).toEqual(["server-a", "server-b"]);
		expect(scanMaxDepthForPath([], "/media/movie.mkv")).toBe(10);
	});
});

describe("resolveDownloadsPolicy", () => {
	test("reads the server downloads switch live for a path without its own policy", async () => {
		systemSettingsStore.setRuntimeValue("downloads.enabled", false);

		expect(await resolveDownloadsPolicy("/media/movie.mkv")).toBe("disabled");

		systemSettingsStore.setRuntimeValue("downloads.enabled", true);

		expect(await resolveDownloadsPolicy("/media/movie.mkv")).toBe("enabled");
	});
});
