import { afterEach, describe, expect, test } from "bun:test";
import { systemSettingsStore } from "@/config/system-settings.store";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { artworkPolicyForPath, resolveDownloadsPolicy } from "./library-policy.service";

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

describe("resolveDownloadsPolicy", () => {
	test("reads the server downloads switch live for a path without its own policy", async () => {
		systemSettingsStore.setRuntimeValue("downloads.enabled", false);

		expect(await resolveDownloadsPolicy("/media/movie.mkv")).toBe("disabled");

		systemSettingsStore.setRuntimeValue("downloads.enabled", true);

		expect(await resolveDownloadsPolicy("/media/movie.mkv")).toBe("enabled");
	});
});
