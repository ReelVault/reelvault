import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { fileExists } from "@/utils/filesystem/file.utils";

import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../../tests/helpers/wait.helper";
import { sidecarRebuildService } from "./sidecar-rebuild.service";

const db = useTestDatabase();
const SIDECAR = "movie.reelvault.nfo";
let root: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "rv-sidecar-rebuild-"));
	const client = db.client();
	await client.insert(schema.users).values({
		id: "admin-1",
		name: "Admin",
		email: "admin@example.com",
		emailVerified: true,
		role: "admin",
	});
	await client.insert(schema.libraries).values({
		id: "lib-rebuild",
		name: "Rebuild Movies",
		type: "movies",
		metadataStorageMode: "database_and_sidecar",
		sidecarFlavor: "reelvault",
	});
	await client.insert(schema.libraryPaths).values({
		id: "path-rebuild",
		libraryId: "lib-rebuild",
		stableKey: "path-rebuild",
		path: root,
	});
});

afterEach(async () => {
	await removeTree(root);
});

async function seedMovie(metadataId: string, relativePath: string): Promise<string> {
	const filePath = join(root, relativePath);
	const client = db.client();
	await client.insert(schema.metadata).values({
		id: metadataId,
		stableKey: metadataId,
		title: `Title ${metadataId}`,
		type: "movie",
		releaseDate: "2020-01-01",
	});
	await client.insert(schema.movies).values({ id: `movie-${metadataId}`, stableKey: metadataId, metadataId });
	await client.insert(schema.mediaFiles).values({
		id: `file-${metadataId}`,
		libraryId: "lib-rebuild",
		metadataId,
		movieId: `movie-${metadataId}`,
		filePath,
		fileName: basename(filePath),
	});

	return filePath;
}

describe("admin sidecar rebuild", () => {
	test("writes a document from the database and keeps one backup of the previous file", async () => {
		const directory = join(root, "Movie");
		await mkdir(directory);
		await seedMovie("movie-a", "Movie/Movie.mkv");
		await writeFile(join(directory, SIDECAR), "hand written document");
		await writeFile(join(directory, "notes.txt"), "keep me");

		const result = await sidecarRebuildService.rebuild({ libraryId: "lib-rebuild" });

		expect(result).toMatchObject({ titles: 1, written: 1, skipped: 0, failed: 0 });
		expect(await readFile(join(directory, SIDECAR), "utf8")).toContain("Title movie-a");
		expect(await readFile(join(directory, `${SIDECAR}.bak`), "utf8")).toBe("hand written document");
		expect(await readFile(join(directory, "notes.txt"), "utf8")).toBe("keep me");
		expect((await readdir(directory)).toSorted()).toEqual([SIDECAR, `${SIDECAR}.bak`, "notes.txt"]);
	});

	test("no-overwrite keeps existing documents byte-for-byte and creates no backup", async () => {
		const directory = join(root, "Movie");
		await mkdir(directory);
		await seedMovie("movie-a", "Movie/Movie.mkv");
		await writeFile(join(directory, SIDECAR), "hand written document");

		const result = await sidecarRebuildService.rebuild({ libraryId: "lib-rebuild", noOverwrite: true });

		expect(result).toMatchObject({ written: 0, skipped: 1, failed: 0 });
		expect(await readFile(join(directory, SIDECAR), "utf8")).toBe("hand written document");
		expect(await fileExists(join(directory, `${SIDECAR}.bak`))).toBe(false);
	});

	test("reports a missing media path and still rebuilds its document from the database", async () => {
		const directory = join(root, "Offline");
		await mkdir(directory);
		const filePath = await seedMovie("movie-offline", "Offline/Offline.mkv");

		const result = await sidecarRebuildService.rebuild({ libraryId: "lib-rebuild" });

		expect(result).toMatchObject({ written: 1, failed: 0, missingMediaPathCount: 1 });
		expect(result.missingMediaPaths).toEqual([filePath]);
		expect(await fileExists(join(directory, SIDECAR))).toBe(true);
	});

	test("reports one failed title while the rest of the batch is written", async () => {
		await mkdir(join(root, "Good"));
		await seedMovie("movie-good", "Good/Good.mkv");
		await seedMovie("movie-blocked", "Blocked/Bad.mkv");
		await writeFile(join(root, "Blocked"), "a file, not a directory");

		const result = await sidecarRebuildService.rebuild({ libraryId: "lib-rebuild" });

		expect(result).toMatchObject({ titles: 2, written: 1, failed: 1 });
		expect(await fileExists(join(root, "Good", SIDECAR))).toBe(true);
		expect(await fileExists(join(root, "Blocked", SIDECAR))).toBe(false);
	});

	test("a dry run counts planned documents without writing anything", async () => {
		const directory = join(root, "Movie");
		await mkdir(directory);
		await seedMovie("movie-a", "Movie/Movie.mkv");
		await writeFile(join(directory, "Movie.mkv"), "video bytes");
		await writeFile(join(directory, SIDECAR), "hand written document");

		const result = await sidecarRebuildService.dryRun({ libraryId: "lib-rebuild" });

		expect(result).toMatchObject({ titleCount: 1, sidecarCount: 1, existingCount: 1, missingMediaPathCount: 0 });
		expect(await readFile(join(directory, SIDECAR), "utf8")).toBe("hand written document");
		expect((await readdir(directory)).toSorted()).toEqual(["Movie.mkv", SIDECAR]);
	});

	test("a rebuild scoped to one title writes only that title and audits the run", async () => {
		await mkdir(join(root, "First"));
		await mkdir(join(root, "Second"));
		await seedMovie("movie-first", "First/First.mkv");
		await seedMovie("movie-second", "Second/Second.mkv");

		const result = await sidecarRebuildService.rebuild({ metadataIds: ["movie-first"] }, { actorUserId: "admin-1" });

		expect(result).toMatchObject({ titles: 1, written: 1, failed: 0 });
		expect(await fileExists(join(root, "First", SIDECAR))).toBe(true);
		expect(await fileExists(join(root, "Second", SIDECAR))).toBe(false);
		const readAudit = async () =>
			await db
				.client()
				.select({
					action: schema.adminAuditLogs.action,
					resourceType: schema.adminAuditLogs.resourceType,
					resourceId: schema.adminAuditLogs.resourceId,
				})
				.from(schema.adminAuditLogs);
		await waitFor(async () => (await readAudit()).length === 1);
		expect(await readAudit()).toEqual([{ action: "update", resourceType: "sidecar_rebuild", resourceId: "movie-first" }]);
	});

	test("refuses an invalid scope, an unknown title and a traversal id with stable codes", async () => {
		await expect(sidecarRebuildService.rebuild({ libraryId: "lib-rebuild", metadataIds: ["movie-a"] })).rejects.toMatchObject({
			category: "validation",
			code: "sidecar.rebuild_scope_invalid",
		});
		await expect(sidecarRebuildService.rebuild({ metadataIds: ["unknown"] })).rejects.toMatchObject({
			category: "not_found",
			code: "sidecar.title_not_found",
		});
		await expect(sidecarRebuildService.rebuild({ libraryId: "../outside" })).rejects.toMatchObject({
			category: "validation",
			code: "sidecar.invalid_id",
		});
	});
});
