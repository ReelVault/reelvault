import { afterEach, describe, expect, test } from "bun:test";

import { systemSettingsStore } from "@/config/system-settings.store";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import type { LocalLibraryWithRelations } from "@/utils/media/library.types";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { resolveTrickplayAutoGeneration, resolveTrickplayStorageMode } from "./trickplay-storage.service";

const activeStubs: Array<{ restore(): void }> = [];

function libraryWith(
	trickplayStorageMode: "global" | "sidecar" | null,
	paths: ReadonlyArray<{ path: string; mode: "global" | "sidecar" | null }>,
): LocalLibraryWithRelations {
	return {
		id: "lib-1",
		name: "Movies",
		type: "movies",
		sortOrder: 0,
		imageId: null,
		icon: null,
		metadataStorageMode: "database",
		sidecarFlavor: "reelvault",
		metadataLanguage: null,
		scanTimeoutMinutes: null,
		trickplayStorageMode,
		createdAt: "1970-01-01T00:00:00.000Z",
		updatedAt: "1970-01-01T00:00:00.000Z",
		paths: paths.map((entry, index) => ({
			id: `path-${index}`,
			libraryId: "lib-1",
			stableKey: `path-${index}`,
			path: entry.path,
			isActive: true,
			metadataStorageMode: null,
			trickplayStorageMode: entry.mode,
			createdAt: "1970-01-01T00:00:00.000Z",
			updatedAt: "1970-01-01T00:00:00.000Z",
		})),
	};
}

function autoLibraryWith(auto: boolean | null, pathAuto: boolean | null): LocalLibraryWithRelations {
	const base = libraryWith(null, [{ path: "/media", mode: null }]);

	return {
		...base,
		trickplayAutoOnRefresh: auto,
		paths: base.paths.map((path) => ({ ...path, trickplayAutoOnRefresh: pathAuto })),
	};
}

afterEach(() => {
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.deleteRuntimeValues(["trickplay.storageMode", "trickplay.autoOnRefresh"]);
});

describe("resolveTrickplayStorageMode", () => {
	test("uses the server default when the library is unknown", async () => {
		systemSettingsStore.setRuntimeValue("trickplay.storageMode", "sidecar");
		activeStubs.push(stubMethod(librariesRepository, "findWithPaths", async () => undefined));

		expect(await resolveTrickplayStorageMode("missing", "/media/Movies/movie.mkv")).toBe("sidecar");
	});

	test("uses the library override when no path matches", async () => {
		activeStubs.push(stubMethod(librariesRepository, "findWithPaths", async () => libraryWith("sidecar", [])));

		expect(await resolveTrickplayStorageMode("lib-1", "/other/movie.mkv")).toBe("sidecar");
	});

	test("the longest matching path wins over the library default", async () => {
		activeStubs.push(
			stubMethod(librariesRepository, "findWithPaths", async () =>
				libraryWith("sidecar", [
					{ path: "/media", mode: "sidecar" },
					{ path: "/media/Movies", mode: "global" },
				]),
			),
		);

		expect(await resolveTrickplayStorageMode("lib-1", "/media/Movies/movie.mkv")).toBe("global");
	});

	test("a path with no override inherits the library default", async () => {
		activeStubs.push(
			stubMethod(librariesRepository, "findWithPaths", async () => libraryWith("sidecar", [{ path: "/media", mode: null }])),
		);

		expect(await resolveTrickplayStorageMode("lib-1", "/media/Movies/movie.mkv")).toBe("sidecar");
	});

	test("loads the library without stats (the call is the invariant: trickplay reads only paths and modes)", async () => {
		const stub = stubMethod(librariesRepository, "findWithPaths", async () => libraryWith("sidecar", [{ path: "/media", mode: "global" }]));
		activeStubs.push(stub);

		expect(await resolveTrickplayStorageMode("lib-1", "/media/Movies/movie.mkv")).toBe("global");
		expect(stub.calls[0]?.[2]).toEqual({ skipStats: true });
	});
});

describe("resolveTrickplayAutoGeneration", () => {
	test("uses the server default when the library is unknown", async () => {
		systemSettingsStore.setRuntimeValue("trickplay.autoOnRefresh", false);
		activeStubs.push(stubMethod(librariesRepository, "findWithPaths", async () => undefined));

		expect(await resolveTrickplayAutoGeneration("missing", "/media/Movies/movie.mkv")).toBe(false);
	});

	test("a library override of false is honored, not treated as an absent value", async () => {
		systemSettingsStore.setRuntimeValue("trickplay.autoOnRefresh", true);
		activeStubs.push(stubMethod(librariesRepository, "findWithPaths", async () => autoLibraryWith(false, null)));

		expect(await resolveTrickplayAutoGeneration("lib-1", "/media/Movies/movie.mkv")).toBe(false);
	});

	test("the longest matching path overrides the library", async () => {
		activeStubs.push(stubMethod(librariesRepository, "findWithPaths", async () => autoLibraryWith(true, false)));

		expect(await resolveTrickplayAutoGeneration("lib-1", "/media/Movies/movie.mkv")).toBe(false);
	});

	test("loads the library without stats (the call is the invariant: trickplay reads only paths and modes)", async () => {
		const stub = stubMethod(librariesRepository, "findWithPaths", async () => autoLibraryWith(true, false));
		activeStubs.push(stub);

		expect(await resolveTrickplayAutoGeneration("lib-1", "/media/Movies/movie.mkv")).toBe(false);
		expect(stub.calls[0]?.[2]).toEqual({ skipStats: true });
	});
});
