import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { toResourceActionContext } from "@/services/auth/resource-actions.service";
import { resolveLibraryLanguage } from "@/services/catalog/metadata/providers/library-metadata-language.resolver";
import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { insertLibraries, insertLibraryPaths } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { deleteLibrary, getAllLibraries, getLibraryById, updateLibrary } from "./crud.service";

const db = useTestDatabase();

describe("deleteLibrary", () => {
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
		const context = toResourceActionContext({ role: "admin" }, null, { trickplay: false, downloads: true });

		const detail = await getLibraryById(library.id, undefined, undefined, context);

		expect(detail.actions).toEqual({ manage: { allowed: true } });
		expect(detail.name).toBe("Polish");
		expect(detail.metadataLanguage).toBe("pl");
	});

	test("refuses library management to a regular user", async () => {
		const [library] = await insertLibraries(db.client(), { name: "Movies", type: "movies" });
		if (!library) throw new Error("Expected the library insert to return a row");
		const context = toResourceActionContext({ role: "user" }, null, { trickplay: false, downloads: true });

		const detail = await getLibraryById(library.id, undefined, undefined, context);

		expect(detail.actions).toEqual({ manage: { allowed: false, reason: "permission.denied" } });
		expect(detail.name).toBe("Movies");
	});
});

describe("updateLibrary paths", () => {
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

describe("global library order", () => {
	test("uses the server setting for the default page and leaves explicit sorting alone", async () => {
		const [first, second, third] = await insertLibraries(db.client(), [
			{ name: "Alpha", type: "movies" },
			{ name: "Bravo", type: "movies" },
			{ name: "Charlie", type: "movies" },
		]);
		if (!(first && second && third)) throw new Error("Expected libraries");
		systemSettingsStore.setRuntimeValue("catalog.libraryOrder", `${third.id},${first.id},${second.id}`);

		try {
			const ordered = await getAllLibraries();
			expect(ordered.data.map((library) => library.name)).toEqual(["Charlie", "Alpha", "Bravo"]);

			const explicit = await getAllLibraries({ sortBy: "name", sortOrder: "asc" });
			expect(explicit.data.map((library) => library.name)).toEqual(["Alpha", "Bravo", "Charlie"]);
		} finally {
			systemSettingsStore.deleteRuntimeValues(["catalog.libraryOrder"]);
		}
	});
});
