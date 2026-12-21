import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { getFileNameWithoutExt } from "@/utils/filesystem/path.utils";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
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
	restoreModuleMocks();
	for (const path of createdCacheFiles.splice(0)) await rm(path, { force: true });
	for (const root of createdRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

const realGetFileNameWithoutExt = getFileNameWithoutExt;

interface SeededCache {
	readonly kept: string[];
	readonly orphans: string[];
	readonly sizes: Map<string, number>;
}

/** A temp library holding one nested movie whose `<prefix>-keep` subtitle row exists. */
async function seedLibraryWithKeptSubtitle(): Promise<{ libraryRoot: string }> {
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

	return { libraryRoot };
}

/** One referenced rendition plus the legacy, path-keyed and sidecar orphans the sweep must find. */
async function seedCaches(): Promise<SeededCache> {
	const { libraryRoot } = await seedLibraryWithKeptSubtitle();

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

test("resolves each aged rendition's subtitle id once", async () => {
	const { kept, orphans } = await seedCaches();
	let calls = 0;
	mockModuleWithRealExports("@/utils/filesystem/path.utils", {
		getFileNameWithoutExt: (path: string) => {
			calls++;

			return realGetFileNameWithoutExt(path);
		},
	});

	const result = await cleanupOrphanSubtitleCaches({ dryRun: true, minAgeMs: 0 });

	expect(result.orphanCandidates.toSorted()).toEqual([...orphans].toSorted());
	expect(calls).toBe(kept.length + orphans.length);
});

test("an orphan younger than the grace period is not a candidate", async () => {
	const { orphans } = await seedCaches();

	const result = await cleanupOrphanSubtitleCaches({ minAgeMs: SUBTITLE_ORPHAN_MIN_AGE_MS });

	expect(result.orphanCandidates).toEqual([]);
	expect(result.deletedCount).toBe(0);
	for (const path of orphans) expect(await Bun.file(path).exists()).toBe(true);
});

/** The unpublished sibling a failed adoption leaves beside a rendition: `<id>.vtt.<uuid>.tmp`. */
const ABANDONED_TEMP_SUFFIX = ".vtt.123e4567-e89b-12d3-a456-426614174000.tmp";

interface SeededTemporaries {
	readonly kept: string;
	readonly temporaries: string[];
	readonly unrelated: string;
	readonly sizes: Map<string, number>;
}

/** The unpublished sibling an interrupted manifest write leaves behind: `manifest.json.<uuid>.tmp`. */
const ABANDONED_MANIFEST_TEMP_SUFFIX = ".123e4567-e89b-12d3-a456-426614174000.tmp";

/** One referenced rendition, its abandoned copy temp, a nested-sidecar temp, abandoned manifest temps and an unrelated `.tmp` file. */
async function seedAbandonedTemporaries(): Promise<SeededTemporaries> {
	const { libraryRoot } = await seedLibraryWithKeptSubtitle();

	const kept = join(serverConfig.paths.subtitles, `${prefix}-keep.vtt`);
	const temporaries = [
		join(serverConfig.paths.subtitles, `${prefix}-keep${ABANDONED_TEMP_SUFFIX}`),
		join(libraryRoot, "Movie (2020)", ".reelvault-subtitles", `${prefix}-gone${ABANDONED_TEMP_SUFFIX}`),
		join(serverConfig.paths.subtitles, "by-path", "ab", "hash", `manifest.json${ABANDONED_MANIFEST_TEMP_SUFFIX}`),
		join(libraryRoot, "Movie (2020)", ".reelvault-subtitles", `manifest.json${ABANDONED_MANIFEST_TEMP_SUFFIX}`),
	];
	const unrelated = join(serverConfig.paths.subtitles, "user-note.tmp");
	const sizes = new Map<string, number>();
	for (const [index, path] of [kept, ...temporaries, unrelated].entries()) {
		const content = `WEBVTT\n${"y".repeat(index)}\n`;
		await writeCacheFile(path, content);
		sizes.set(path, Buffer.byteLength(content));
	}

	return { kept, temporaries, unrelated, sizes };
}

test("a sweep reports and deletes abandoned copy and manifest temps in the central and sidecar caches", async () => {
	const { kept, temporaries, unrelated, sizes } = await seedAbandonedTemporaries();

	const dryRun = await cleanupOrphanSubtitleCaches({ dryRun: true, minAgeMs: 0 });

	expect(dryRun.orphanCandidates.toSorted()).toEqual([...temporaries].toSorted());
	expect(dryRun.deletedCount).toBe(0);
	for (const path of temporaries) expect(await Bun.file(path).exists()).toBe(true);

	const result = await cleanupOrphanSubtitleCaches({ minAgeMs: 0 });

	expect(result.deletedCount).toBe(temporaries.length);
	expect(result.freedBytes).toBe(temporaries.reduce((sum, path) => sum + (sizes.get(path) ?? 0), 0));
	for (const path of temporaries) expect(await Bun.file(path).exists()).toBe(false);
	// The temp of a still-referenced rendition is swept, the rendition itself and the unrelated file are not.
	expect(await Bun.file(kept).exists()).toBe(true);
	expect(await Bun.file(unrelated).exists()).toBe(true);
});

test("a temporary copy younger than the grace period is not a candidate", async () => {
	const { temporaries } = await seedAbandonedTemporaries();

	const result = await cleanupOrphanSubtitleCaches({ minAgeMs: SUBTITLE_ORPHAN_MIN_AGE_MS });

	expect(result.orphanCandidates).toEqual([]);
	expect(result.deletedCount).toBe(0);
	for (const path of temporaries) expect(await Bun.file(path).exists()).toBe(true);
});

interface SeededUploads {
	readonly kept: string[];
	readonly orphans: string[];
}

/** A manifest as the upload path writes it; only the id and file name matter to the sweep. */
function uploadManifest(subtitleId: string, fileName: string): string {
	return `${JSON.stringify(
		{
			version: 1,
			pathKey: "a".repeat(64),
			filePath: "/media/upload-movie.mkv",
			language: "en",
			label: null,
			format: "srt",
			fileName,
			contentHash: "b".repeat(64),
			size: 38,
			subtitleId,
		},
		null,
		2,
	)}\n`;
}

/**
 * Two uploads with a live row (the stored file and its manifest), one stored file
 * with no row and no manifest (a crash between the write and the insert), and a
 * manifest whose row is gone together with the file it names.
 */
async function seedUploads(): Promise<SeededUploads> {
	const mediaFileId = await insertMovieMediaFile(db.client(), "/media/upload-movie.mkv", "cache-upload-movie");
	const keptDirectory = join(serverConfig.paths.subtitles, "by-upload", "ab", "a".repeat(64));
	const orphanDirectory = join(serverConfig.paths.subtitles, "by-upload", "cd", "c".repeat(64));
	const keptId = `${prefix}-upload-kept`;
	const goneId = `${prefix}-upload-gone`;
	const keptData = join(keptDirectory, "kept.srt");
	const goneData = join(orphanDirectory, "gone.srt");
	const kept = [keptData, join(keptDirectory, `upload-manifest-${keptId}.json`)];
	const orphans = [join(orphanDirectory, "crashed.srt"), goneData, join(orphanDirectory, `upload-manifest-${goneId}.json`)];

	await db
		.client()
		.insert(schema.subtitles)
		.values({ id: keptId, mediaFileId, language: "en", format: "srt", type: "external", filePath: keptData });
	for (const path of [keptData, ...orphans]) await writeCacheFile(path, "1\n00:00:01,000 --> 00:00:02,000\nHello\n");
	await writeCacheFile(kept[1] ?? "", uploadManifest(keptId, "kept.srt"));
	await writeCacheFile(orphans[2] ?? "", uploadManifest(goneId, "gone.srt"));

	return { kept, orphans };
}

test("a sweep of the upload tree removes the files a crash left without a row and keeps the referenced ones", async () => {
	const { kept, orphans } = await seedUploads();

	const result = await cleanupOrphanSubtitleCaches({ minAgeMs: 0 });

	expect(result.orphanCandidates.toSorted()).toEqual([...orphans].toSorted());
	for (const path of kept) expect(await Bun.file(path).exists()).toBe(true);
	for (const path of orphans) expect(await Bun.file(path).exists()).toBe(false);
});

test("an upload file younger than the grace period is not a candidate", async () => {
	const { orphans } = await seedUploads();

	const result = await cleanupOrphanSubtitleCaches({ minAgeMs: SUBTITLE_ORPHAN_MIN_AGE_MS });

	expect(result.orphanCandidates).toEqual([]);
	for (const path of orphans) expect(await Bun.file(path).exists()).toBe(true);
});
