import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rejectPluginHook } from "@reelvault/sdk/plugin";
import { eq } from "drizzle-orm";

import { env } from "@/config/env.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { toResourceActionContext } from "@/services/auth/permissions/resource-actions.service";
import { resolveLibraryLanguage } from "@/services/catalog/metadata/providers/library-metadata-language.resolver";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { pluginHookBus } from "@/system/extensions/plugin.hooks";
import {
	getCachedResponseBody,
	invalidateResponseBodies,
	responseCacheKey,
	setCachedResponseBody,
} from "@/utils/cache/response-body.cache";

import { PNG_ICON } from "../../../tests/helpers/library-icon.fixture";
import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../tests/helpers/method-stub.helper";
import {
	insertLibraries,
	insertLibraryPaths,
	insertMediaFiles,
	insertMetadata,
	insertMovies,
	selectLibraries,
} from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../tests/helpers/wait.helper";
import { createLibrary, deleteLibrary, getAllLibraries, getLibraryById, updateLibrary } from "./crud.service";
import { uploadLibraryIcon } from "./icon.service";
import { libraryIconPath } from "./library-icon.utils";
import { libraryWatcherService } from "./watching/library-watcher.service";

const db = useTestDatabase();

// Hooks and event subscriptions are process-wide: each test removes what it registered.
const unregisters: Array<() => void> = [];
const tempRoots: string[] = [];
const stubs: MethodStub[] = [];

// Creating or deleting a library starts or stops its filesystem watchers; these tests use temporary roots
// that are removed after each test, so the watchers are stubbed out.
beforeEach(() => {
	stubs.push(stubMethod(libraryWatcherService, "syncWatchers", () => Promise.resolve()));
});

afterEach(async () => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	for (const unregister of unregisters.splice(0)) unregister();
	for (const root of tempRoots.splice(0)) await rm(root, { recursive: true, force: true });
	invalidateResponseBodies();
});

async function makeRoot(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "rv-library-root-"));
	tempRoots.push(root);

	return root;
}

describe("deleteLibrary", () => {
	test("flushes cached metadata lists, continue watching and seasons after deleting a library", async () => {
		const [library] = await insertLibraries(db.client(), { name: "Cached", type: "movies" });
		if (!library) throw new Error("Expected the library insert to return a row");
		const keys = ["/v1/metadata?page=1", "/v1/me/continue-watching", "/v1/seasons?seriesId=show-1"].map((pathWithQuery) =>
			responseCacheKey({ pathWithQuery, cookie: "", profileId: "", auth: "", apiKey: "" }),
		);
		for (const key of keys) {
			setCachedResponseBody(key, {
				etag: "e",
				body: new TextEncoder().encode("{}"),
				bodyByteLength: 2,
				expiresAt: Date.now() + 60_000,
				encoded: new Map(),
			});
			expect(getCachedResponseBody(key)).not.toBeUndefined();
		}

		await deleteLibrary(library.id);

		for (const key of keys) expect(getCachedResponseBody(key)).toBeUndefined();
	});

	test("drops the deleted library's metadata-language override from the cache", async () => {
		const [library] = await insertLibraries(db.client(), { name: "Polish", type: "movies", metadataLanguage: "pl" });
		if (!library) throw new Error("Expected the library insert to return a row");
		expect(await resolveLibraryLanguage(library.id)).toBe("pl");

		await deleteLibrary(library.id);

		expect(await resolveLibraryLanguage(library.id)).toBeUndefined();
	});

	test("removes the sidecar subtitle directory of the library's videos", async () => {
		const libraryRoot = await mkdtemp(join(tmpdir(), "rv-library-subtitles-"));
		try {
			const videoDirectory = join(libraryRoot, "Movie (2020)");
			const mediaFileId = await insertMovieMediaFile(db.client(), join(videoDirectory, "movie.mkv"), "sidecar-movie");
			const [mediaFile] = await db
				.client()
				.select({ libraryId: schema.mediaFiles.libraryId })
				.from(schema.mediaFiles)
				.where(eq(schema.mediaFiles.id, mediaFileId));
			if (!mediaFile) throw new Error("Expected the seeded media file");
			await insertLibraryPaths(db.client(), {
				libraryId: mediaFile.libraryId,
				stableKey: `sidecar-${mediaFile.libraryId}`,
				path: libraryRoot,
			});
			await db.client().insert(schema.subtitles).values({
				id: "subtitle-sidecar",
				mediaFileId,
				language: "en",
				format: "vtt",
				type: "embedded",
				streamIndex: 2,
			});
			const sidecarDirectory = join(videoDirectory, ".reelvault-subtitles");
			await mkdir(sidecarDirectory, { recursive: true });
			await writeFile(join(sidecarDirectory, "subtitle-sidecar.vtt"), "WEBVTT\n");
			await writeFile(join(sidecarDirectory, "manifest.json"), "{}\n");

			await deleteLibrary(mediaFile.libraryId);

			expect(existsSync(join(sidecarDirectory, "subtitle-sidecar.vtt"))).toBe(false);
			expect(existsSync(sidecarDirectory)).toBe(false);
		} finally {
			await rm(libraryRoot, { recursive: true, force: true });
		}
	});
});

describe("getLibraryById", () => {
	test("attaches manage to the detail read without dropping the library fields", async () => {
		const [library] = await insertLibraries(db.client(), { name: "Polish", type: "movies", metadataLanguage: "pl" });
		if (!library) throw new Error("Expected the library insert to return a row");
		const context = toResourceActionContext({ role: "admin" }, null, { trickplay: false, downloads: true, cast: false, discovery: false });

		const detail = await getLibraryById(library.id, undefined, undefined, context);

		expect(detail.actions).toEqual({ manage: { allowed: true } });
		expect(detail.name).toBe("Polish");
		expect(detail.metadataLanguage).toBe("pl");
	});

	test("refuses library management to a regular user", async () => {
		const [library] = await insertLibraries(db.client(), { name: "Movies", type: "movies" });
		if (!library) throw new Error("Expected the library insert to return a row");
		const context = toResourceActionContext({ role: "user" }, null, { trickplay: false, downloads: true, cast: false, discovery: false });

		const detail = await getLibraryById(library.id, undefined, undefined, context);

		expect(detail.actions).toEqual({ manage: { allowed: false, code: "permission.denied" } });
		expect(detail.name).toBe("Movies");
	});

	test("attaches the stored provider priorities to a service-direct detail read", async () => {
		const [library] = await insertLibraries(db.client(), { id: "lib-service-direct", name: "Direct movies", type: "movies" });
		if (!library) throw new Error("Expected the library insert to return a row");
		await db
			.client()
			.insert(schema.libraryProviderSettings)
			.values([
				{ libraryId: library.id, providerId: "provider-a", priority: 1, enabled: true },
				{ libraryId: library.id, providerId: "provider-b", priority: 2, enabled: false },
			]);

		const detail = await getLibraryById(library.id);

		expect(detail.name).toBe("Direct movies");
		expect(detail.providerPriorities?.map((priority) => priority.providerId)).toEqual(["provider-a", "provider-b"]);
		expect(detail.providerPriorities?.map((priority) => priority.priority)).toEqual([1, 2]);
		expect(detail.providerPriorities?.map((priority) => priority.enabled)).toEqual([true, false]);
		expect(Object.keys(detail.providerPriorities?.[0] ?? {}).toSorted()).toEqual(["enabled", "libraryId", "priority", "providerId"]);
	});

	test("answers a detail read told to skip provider priorities without the key", async () => {
		const [library] = await insertLibraries(db.client(), { id: "lib-service-skipped", name: "Skipped movies", type: "movies" });
		if (!library) throw new Error("Expected the library insert to return a row");
		await db
			.client()
			.insert(schema.libraryProviderSettings)
			.values({ libraryId: library.id, providerId: "provider-a", priority: 1, enabled: true });

		const detail = await getLibraryById(library.id, undefined, { skipProviderPriorities: true });

		expect(detail.name).toBe("Skipped movies");
		expect(Object.keys(detail)).not.toContain("providerPriorities");
	});
});

describe("getAllLibraries", () => {
	/** One library with one path and one 1000-byte media file, under the given ids. */
	async function seedListedLibrary(id: string, name: string, root: string): Promise<void> {
		const stem = id.slice("lib-".length);
		const [library] = await insertLibraries(db.client(), { id, name, type: "movies" });
		if (!library) throw new Error("Expected the library insert to return a row");
		await insertLibraryPaths(db.client(), { id: `path-${id}`, libraryId: library.id, stableKey: `${id}:root`, path: root });
		await insertMetadata(db.client(), {
			id: `meta-${stem}`,
			stableKey: `meta-${stem}`,
			title: "Listed film",
			type: "movie",
			releaseDate: "2020-01-01",
		});
		await insertMovies(db.client(), { id: `movie-${stem}`, stableKey: `meta-${stem}`, metadataId: `meta-${stem}` });
		await insertMediaFiles(db.client(), {
			id: `mf-${stem}`,
			libraryId: library.id,
			metadataId: `meta-${stem}`,
			movieId: `movie-${stem}`,
			filePath: `${root}/film.mkv`,
			fileName: "film.mkv",
			size: 1000,
		});
	}

	test("carries paths and the media count on a service-direct list read", async () => {
		await seedListedLibrary("lib-service-list", "Listed movies", "/media/listed");

		const page = await getAllLibraries({ limit: 50 });
		const row = page.data.find((entry) => entry.id === "lib-service-list");

		expect(row?.name).toBe("Listed movies");
		expect(row?.paths.map((path) => path.path)).toEqual(["/media/listed"]);
		expect(row?.totalMediaFiles).toBe(1);
		expect(row?.totalSize).toBe(1000);
	});

	test("answers empty paths and a zero count on a list read told to skip both loads", async () => {
		await seedListedLibrary("lib-service-skip", "Skipped list movies", "/media/skipped");

		const page = await getAllLibraries({ limit: 50 }, { skipPaths: true, skipStats: true });
		const row = page.data.find((entry) => entry.id === "lib-service-skip");

		expect(row?.name).toBe("Skipped list movies");
		expect(row?.paths).toEqual([]);
		expect(row?.totalMediaFiles).toBe(0);
		expect(row?.totalSize).toBe(0);
	});
});

describe("updateLibrary paths", () => {
	test("refuses the filesystem root or the server data directory as a library root", async () => {
		await expect(createLibrary({ name: "WholeHost", type: "movies", paths: [{ path: "/" }] })).rejects.toMatchObject({
			category: "validation",
			code: "library.path_conflict",
		});
		await expect(createLibrary({ name: "ServerData", type: "movies", paths: [{ path: env.ROOT_DIR }] })).rejects.toMatchObject({
			category: "validation",
			code: "library.path_conflict",
		});
	});

	test("allows renaming while an unchanged root is not mounted, but still checks new roots", async () => {
		const [library] = await insertLibraries(db.client(), { name: "Unmounted", type: "movies" });
		if (!library) throw new Error("Expected the library insert to return a row");
		await insertLibraryPaths(db.client(), { libraryId: library.id, stableKey: "unmounted:1", path: "/nonexistent/reelvault-unmounted" });

		const updated = await updateLibrary(library.id, {
			name: "Renamed while offline",
			paths: [{ path: "/nonexistent/reelvault-unmounted" }],
		});

		expect(updated.name).toBe("Renamed while offline");

		await expect(updateLibrary(library.id, { paths: [{ path: "/nonexistent/reelvault-new-root" }] })).rejects.toMatchObject({
			code: "library.path_not_found",
		});
	});
});

describe("library icon", () => {
	test("creates a library with a built-in icon and returns it", async () => {
		const root = await makeRoot();

		const created = await createLibrary({ name: "Films", type: "movies", paths: [{ path: root }], icon: "lucide:film" });

		expect(created.icon).toBe("lucide:film");
	});

	test("refuses a client-set upload icon and a built-in icon past 64 characters, and accepts one of exactly 64", async () => {
		const root = await makeRoot();
		const base = { type: "movies" as const, paths: [{ path: root }] };

		await expect(createLibrary({ ...base, name: "Upload", icon: "upload:2026-01-01T00:00:00.000Z" })).rejects.toMatchObject({
			category: "validation",
			code: "library.invalid_icon",
		});
		await expect(createLibrary({ ...base, name: "Long", icon: `lucide:${"a".repeat(58)}` })).rejects.toMatchObject({
			category: "validation",
			code: "library.invalid_icon",
		});
		const exact = await createLibrary({ ...base, name: "Exact", icon: `lucide:${"a".repeat(57)}` });
		expect(exact.icon).toBe(`lucide:${"a".repeat(57)}`);
	});

	test("updates a library's icon and resets it to the type's default with null", async () => {
		const [library] = await insertLibraries(db.client(), { name: "Shows", type: "tv_shows" });
		if (!library) throw new Error("Expected the library insert to return a row");

		const updated = await updateLibrary(library.id, { icon: "lucide:tv" });
		expect(updated.icon).toBe("lucide:tv");

		const reset = await updateLibrary(library.id, { icon: null });
		expect(reset.icon).toBeNull();
	});

	test("replacing an uploaded icon with a built-in one removes the uploaded file", async () => {
		const [library] = await insertLibraries(db.client(), { name: "Uploaded", type: "movies" });
		if (!library) throw new Error("Expected the library insert to return a row");
		await uploadLibraryIcon(library.id, new File([PNG_ICON], "icon.png", { type: "image/png" }));
		expect(existsSync(libraryIconPath(library.id, "png"))).toBe(true);

		await updateLibrary(library.id, { icon: "lucide:film" });

		expect(existsSync(libraryIconPath(library.id, "png"))).toBe(false);
	});
});

describe("beforeLibraryCreate hook", () => {
	test("applies a renamed library and drops the path the hook removes, keeping the client's options on the path it keeps", async () => {
		const kept = await makeRoot();
		const removed = await makeRoot();
		unregisters.push(
			pluginHookBus.register("rename-plugin", "beforeLibraryCreate", ({ candidate }) => ({
				...candidate,
				name: "Renamed by plugin",
				paths: candidate.paths.slice(0, 1),
			})),
		);

		const created = await createLibrary({
			name: "Movies",
			type: "movies",
			paths: [
				{ path: kept, metadataStorageMode: "sidecar" },
				{ path: removed, metadataStorageMode: "database_and_sidecar" },
			],
		});

		expect(created.name).toBe("Renamed by plugin");
		expect(created.paths).toHaveLength(1);
		expect(created.paths).toMatchObject([{ path: kept, metadataStorageMode: "sidecar" }]);
	});

	test("refuses a hook that changes the library type and creates nothing", async () => {
		const root = await makeRoot();
		unregisters.push(pluginHookBus.register("type-plugin", "beforeLibraryCreate", ({ candidate }) => ({ ...candidate, type: "tv_shows" })));

		await expect(createLibrary({ name: "Typed", type: "movies", paths: [{ path: root }] })).rejects.toMatchObject({
			category: "validation",
			code: "plugin.library_candidate_invalid",
		});

		expect((await selectLibraries(db.client())).map((row) => row.name)).not.toContain("Typed");
	});

	test("a plugin rejection stops the creation with plugin.hook_rejected naming the hook and the plugin", async () => {
		const root = await makeRoot();
		unregisters.push(pluginHookBus.register("closed-plugin", "beforeLibraryCreate", () => rejectPluginHook("Libraries are closed")));

		await expect(createLibrary({ name: "Closed", type: "movies", paths: [{ path: root }] })).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.hook_rejected",
			params: { hook: "beforeLibraryCreate", plugin: "closed-plugin" },
		});

		expect((await selectLibraries(db.client())).map((row) => row.name)).not.toContain("Closed");
	});
});

describe("beforeLibraryCreate hook identity", () => {
	test("creates a library with the client's name and per-path storage modes when no hook is registered", async () => {
		const first = await makeRoot();
		const second = await makeRoot();

		const created = await createLibrary({
			name: "Plain",
			type: "movies",
			paths: [
				{ path: first, metadataStorageMode: "sidecar" },
				{ path: second, metadataStorageMode: "database_and_sidecar" },
			],
		});

		expect(created.name).toBe("Plain");
		expect(created.paths.map((path) => path.path)).toEqual([first, second]);
		expect(created.paths[0]?.metadataStorageMode).toBe("sidecar");
		expect(created.paths[1]?.metadataStorageMode).toBe("database_and_sidecar");
	});

	test("stores the last listed root's storage mode when a path is listed twice", async () => {
		const root = await makeRoot();

		const created = await createLibrary({
			name: "Duplicated",
			type: "movies",
			paths: [
				{ path: root, metadataStorageMode: "sidecar" },
				{ path: root, metadataStorageMode: "database_and_sidecar" },
			],
		});

		expect(created.paths).toHaveLength(1);
		expect(created.paths[0]?.path).toBe(root);
		expect(created.paths[0]?.metadataStorageMode).toBe("database_and_sidecar");
	});

	test("creates the client's library when a hook returns the candidate unchanged", async () => {
		const root = await makeRoot();
		unregisters.push(pluginHookBus.register("echo-plugin", "beforeLibraryCreate", ({ candidate }) => candidate));

		const created = await createLibrary({
			name: "Echoed",
			type: "movies",
			paths: [{ path: root, metadataStorageMode: "sidecar" }],
		});

		expect(created.name).toBe("Echoed");
		expect(created.paths[0]?.path).toBe(root);
		expect(created.paths[0]?.metadataStorageMode).toBe("sidecar");
	});

	test("refuses an empty name when no hook is registered and creates nothing", async () => {
		const root = await makeRoot();

		await expect(createLibrary({ name: "", type: "movies", paths: [{ path: root }] })).rejects.toMatchObject({
			category: "validation",
			code: "plugin.library_candidate_invalid",
		});

		expect((await selectLibraries(db.client())).map((row) => row.name)).not.toContain("");
	});
});
describe("beforeLibraryCreate hook validation", () => {
	test("refuses an empty name when a hook keeps the candidate and creates nothing", async () => {
		const root = await makeRoot();
		unregisters.push(pluginHookBus.register("keep-plugin", "beforeLibraryCreate", () => undefined));

		await expect(createLibrary({ name: "", type: "movies", paths: [{ path: root }] })).rejects.toMatchObject({
			category: "validation",
			code: "plugin.library_candidate_invalid",
		});

		expect((await selectLibraries(db.client())).map((row) => row.name)).not.toContain("");
	});

	test("creates the library under the hook's name when a hook fixes an empty name", async () => {
		const root = await makeRoot();
		unregisters.push(
			pluginHookBus.register("fix-plugin", "beforeLibraryCreate", ({ candidate }) => ({ ...candidate, name: "Fixed by plugin" })),
		);

		const created = await createLibrary({
			name: "",
			type: "movies",
			paths: [{ path: root, metadataStorageMode: "sidecar" }],
		});

		expect(created.name).toBe("Fixed by plugin");
		expect(created.paths[0]?.path).toBe(root);
		expect(created.paths[0]?.metadataStorageMode).toBe("sidecar");
	});

	test("refuses a hook that empties the library name and creates nothing", async () => {
		const root = await makeRoot();
		unregisters.push(pluginHookBus.register("blank-plugin", "beforeLibraryCreate", ({ candidate }) => ({ ...candidate, name: "" })));

		await expect(createLibrary({ name: "Blanked", type: "movies", paths: [{ path: root }] })).rejects.toMatchObject({
			category: "validation",
			code: "plugin.library_candidate_invalid",
		});

		expect((await selectLibraries(db.client())).map((row) => row.name)).not.toContain("Blanked");
	});

	test("refuses a hook that empties a library path and creates nothing", async () => {
		const root = await makeRoot();
		unregisters.push(pluginHookBus.register("hole-plugin", "beforeLibraryCreate", ({ candidate }) => ({ ...candidate, paths: [""] })));

		await expect(createLibrary({ name: "Holed", type: "movies", paths: [{ path: root }] })).rejects.toMatchObject({
			category: "validation",
			code: "plugin.library_candidate_invalid",
		});

		expect((await selectLibraries(db.client())).map((row) => row.name)).not.toContain("Holed");
	});
});

describe("library events", () => {
	test("publishes library.created with the new library's id once the library is stored", async () => {
		const root = await makeRoot();
		const received: Array<{ libraryId: string }> = [];
		unregisters.push(
			pluginEventBus.on("events-recorder", "library.created", (payload) => {
				received.push({ libraryId: payload.libraryId });
			}),
		);

		const created = await createLibrary({ name: "Announced", type: "movies", paths: [{ path: root }] });

		await waitFor(() => received.length === 1);
		expect(received).toEqual([{ libraryId: created.id }]);
	});

	test("publishes library.deleted with the removed library's id", async () => {
		const [library] = await insertLibraries(db.client(), { name: "Removed", type: "movies" });
		if (!library) throw new Error("Expected the library insert to return a row");
		const received: Array<{ libraryId: string }> = [];
		unregisters.push(
			pluginEventBus.on("events-recorder", "library.deleted", (payload) => {
				received.push({ libraryId: payload.libraryId });
			}),
		);

		await deleteLibrary(library.id);

		await waitFor(() => received.length === 1);
		expect(received).toEqual([{ libraryId: library.id }]);
	});
});

describe("deleteLibrary icon", () => {
	test("deleting a library removes its uploaded icon file", async () => {
		const [library] = await insertLibraries(db.client(), { name: "Gone", type: "movies" });
		if (!library) throw new Error("Expected the library insert to return a row");
		await uploadLibraryIcon(library.id, new File([PNG_ICON], "icon.png", { type: "image/png" }));
		expect(existsSync(libraryIconPath(library.id, "png"))).toBe(true);

		await deleteLibrary(library.id);

		expect(existsSync(libraryIconPath(library.id, "png"))).toBe(false);
	});
});
