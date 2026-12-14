import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { insertLibraries, insertLibraryPaths } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { cleanupOrphanSubtitleCaches, SUBTITLE_ORPHAN_MIN_AGE_MS } from "./subtitle-cache-cleanup.service";

const db = useTestDatabase();
const createdRoots: string[] = [];
const createdCacheFiles: string[] = [];
const prefix = `subtitle-cache-${process.pid}`;

async function tempLibraryRoot(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "rv-subtitle-cache-"));
	createdRoots.push(root);

	return root;
}

async function writeCacheFile(path: string, content: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, content);
	createdCacheFiles.push(path);
}

afterEach(async () => {
	for (const path of createdCacheFiles.splice(0)) await rm(path, { force: true });
	for (const root of createdRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

interface SeededCache {
	readonly kept: string[];
	readonly orphans: string[];
	readonly sizes: Map<string, number>;
}

/** One referenced rendition plus the legacy, path-keyed and sidecar orphans the sweep must find. */
async function seedCaches(): Promise<SeededCache> {
	const libraryRoot = await tempLibraryRoot();
	const [library] = await insertLibraries(db.client(), { name: `Subtitle cache ${prefix}`, type: "movies" });
	if (!library) throw new Error("Expected the library insert to return a row");
	await insertLibraryPaths(db.client(), { libraryId: library.id, stableKey: `${prefix}-path`, path: libraryRoot });
	const mediaFileId = await insertMovieMediaFile(db.client(), join(libraryRoot, "Movie (2020)", "movie.mkv"), "cache-movie");
	await db
		.client()
		.insert(schema.subtitles)
		.values({
			id: `${prefix}-keep`,
			mediaFileId,
			language: "en",
			format: "vtt",
			type: "embedded",
			streamIndex: 2,
		});

	const kept = [
		join(serverConfig.paths.subtitles, `${prefix}-keep.vtt`),
		// The referenced rendition in the sidecar folder beside the nested video.
		join(libraryRoot, "Movie (2020)", ".reelvault-subtitles", `${prefix}-keep.vtt`),
	];
	const orphans = [
		join(serverConfig.paths.subtitles, `${prefix}-legacy.vtt`),
		join(serverConfig.paths.subtitles, "by-path", "ab", "hash", `${prefix}-path-keyed.vtt`),
		join(libraryRoot, ".reelvault-subtitles", `${prefix}-sidecar.vtt`),
		// An orphan in the sidecar folder beside the nested video, not at the library root.
		join(libraryRoot, "Movie (2020)", ".reelvault-subtitles", `${prefix}-nested-sidecar.vtt`),
	];
	const sizes = new Map<string, number>();
	for (const [index, path] of [...kept, ...orphans].entries()) {
		const content = `WEBVTT\n${"x".repeat(index)}\n`;
		await writeCacheFile(path, content);
		sizes.set(path, Buffer.byteLength(content));
	}

	return { kept, orphans, sizes };
}

test("a dry run lists every orphan cache file and removes nothing", async () => {
	const { kept, orphans } = await seedCaches();

	const result = await cleanupOrphanSubtitleCaches({ dryRun: true, minAgeMs: 0 });

	expect(result.orphanCandidates.toSorted()).toEqual([...orphans].toSorted());
	expect(result.deletedCount).toBe(0);
	expect(result.freedBytes).toBe(0);
	expect(result.scannedCount).toBeGreaterThanOrEqual(orphans.length + kept.length);
	for (const path of [...kept, ...orphans]) expect(await Bun.file(path).exists()).toBe(true);
});

test("a real sweep deletes the orphan caches and leaves the referenced rendition", async () => {
	const { kept, orphans, sizes } = await seedCaches();

	const result = await cleanupOrphanSubtitleCaches({ minAgeMs: 0 });

	expect(result.deletedCount).toBe(orphans.length);
	expect(result.freedBytes).toBe(orphans.reduce((sum, path) => sum + (sizes.get(path) ?? 0), 0));
	for (const path of kept) expect(await Bun.file(path).exists()).toBe(true);
	for (const path of orphans) expect(await Bun.file(path).exists()).toBe(false);
});

test("an orphan younger than the grace period is not a candidate", async () => {
	const { orphans } = await seedCaches();

	const result = await cleanupOrphanSubtitleCaches({ minAgeMs: SUBTITLE_ORPHAN_MIN_AGE_MS });

	expect(result.orphanCandidates).toEqual([]);
	expect(result.deletedCount).toBe(0);
	for (const path of orphans) expect(await Bun.file(path).exists()).toBe(true);
});
