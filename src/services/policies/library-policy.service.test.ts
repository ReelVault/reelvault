import { afterEach, describe, expect, test } from "bun:test";
import { systemSettingsStore } from "@/config/system-settings.store";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { artworkPolicyForPath, nfoCaseInsensitiveForPath, nfoLookupDepthForPath, resolveDownloadsPolicy } from "./library-policy.service";

useTestDatabase();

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

describe("resolveDownloadsPolicy", () => {
	test("reads the server downloads switch live for a path without its own policy", async () => {
		systemSettingsStore.setRuntimeValue("downloads.enabled", false);

		expect(await resolveDownloadsPolicy("/media/movie.mkv")).toBe("disabled");

		systemSettingsStore.setRuntimeValue("downloads.enabled", true);

		expect(await resolveDownloadsPolicy("/media/movie.mkv")).toBe("enabled");
	});
});
