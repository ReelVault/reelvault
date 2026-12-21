import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
	computeSubtitlePathKey,
	resolveSubtitleDirectory,
	serializeSubtitleManifest,
	SUBTITLE_MANIFEST_FILE,
	subtitleVttPathFor,
} from "@/modules/subtitles/files/subtitle-storage.utils";
import { getFileStats } from "@/utils/filesystem/file.utils";
import { getStorageHealthPort, registerStorageHealthPort } from "@/utils/storage/storage-health.ports";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import {
	adoptCachedSubtitleVtt,
	adoptCachedSubtitleVttFromContext,
	createSubtitleAdoptionContext,
	writeSubtitleCacheManifest,
} from "./subtitle-cache.service";

/** The real unlink, captured before any test replaces the fs/promises module. */
const realUnlink = (createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises")).unlink;

let libraryRoot = "";
let mediaFilePath = "";
let cacheDirectory = "";

beforeEach(async () => {
	libraryRoot = await mkdtemp(join(tmpdir(), "rv-subtitle-cache-"));
	mediaFilePath = join(libraryRoot, "movie.mkv");
	await writeFile(mediaFilePath, "source-bytes");
	cacheDirectory = resolveSubtitleDirectory("global", mediaFilePath);
	await mkdir(cacheDirectory, { recursive: true });
});

afterEach(async () => {
	await rm(libraryRoot, { recursive: true, force: true });
	await rm(cacheDirectory, { recursive: true, force: true });
});

async function writeCacheManifest(fileName: string): Promise<void> {
	const stats = await getFileStats(mediaFilePath);
	if (!stats) throw new Error("Expected the fixture video to exist");
	await writeFile(
		join(cacheDirectory, SUBTITLE_MANIFEST_FILE),
		serializeSubtitleManifest({
			version: 1,
			pathKey: computeSubtitlePathKey(mediaFilePath),
			filePath: mediaFilePath,
			size: stats.size,
			mtimeMs: stats.mtimeMs,
			renditions: [{ subtitleId: "old-sub", streamIndex: 2, fileName }],
		}),
	);
}

async function adoptFromSeededCache(seed: () => Promise<void>): Promise<{ adoptedPath: string | undefined; destinationExists: boolean }> {
	await seed();
	const context = await createSubtitleAdoptionContext(mediaFilePath);
	const adoptedPath = await adoptCachedSubtitleVttFromContext(context, { mediaFilePath, streamIndex: 2, subtitleId: "new-sub" });

	return { adoptedPath, destinationExists: await Bun.file(subtitleVttPathFor("global", mediaFilePath, "new-sub")).exists() };
}

async function writeCacheForCurrentSource(): Promise<void> {
	await writeFile(join(cacheDirectory, "old-sub.vtt"), "WEBVTT\n\nhello");
	await writeCacheManifest("old-sub.vtt");
}

/** Counts the path hashes one code path performs, while the real hash still answers. */
async function countPathHashes(run: () => Promise<unknown>) {
	const realCreateHash = createHash;
	let hashes = 0;
	mockModuleWithRealExports("node:crypto", {
		createHash: (...args: Parameters<typeof createHash>) => {
			hashes += 1;
			return realCreateHash(...args);
		},
	});

	try {
		await run();
		return hashes;
	} finally {
		restoreModuleMocks();
	}
}

describe("adoptCachedSubtitleVtt", () => {
	test("reuses a cached rendition under the new subtitle id", async () => {
		await writeCacheForCurrentSource();

		const adoptedPath = await adoptCachedSubtitleVtt({ mediaFilePath, streamIndex: 2, subtitleId: "new-sub" });

		expect(adoptedPath).toBe(subtitleVttPathFor("global", mediaFilePath, "new-sub"));
		expect(await Bun.file(adoptedPath ?? "").text()).toBe("WEBVTT\n\nhello");
	});

	test("regenerates when the source file changed", async () => {
		await writeCacheForCurrentSource();
		await writeFile(mediaFilePath, "source-bytes-with-more-content");

		expect(await adoptCachedSubtitleVtt({ mediaFilePath, streamIndex: 2, subtitleId: "new-sub" })).toBeUndefined();
	});

	test("does not copy a rendition whose file name escapes the cache directory", async () => {
		const outsidePath = join(cacheDirectory, "../../../../etc/passwd");
		await mkdir(dirname(outsidePath), { recursive: true });
		await writeFile(outsidePath, "root:outside");
		await writeCacheManifest("../../../../etc/passwd");
		try {
			expect(await adoptCachedSubtitleVtt({ mediaFilePath, streamIndex: 2, subtitleId: "new-sub" })).toBeUndefined();
			expect(await Bun.file(subtitleVttPathFor("global", mediaFilePath, "new-sub")).exists()).toBe(false);
		} finally {
			await rm(dirname(outsidePath), { recursive: true, force: true });
		}
	});

	test("adopts two renditions from one parsed manifest snapshot", async () => {
		const stats = await getFileStats(mediaFilePath);
		if (!stats) throw new Error("Expected the fixture video to exist");
		await writeFile(join(cacheDirectory, "old-a.vtt"), "WEBVTT\n\nadopt-a");
		await writeFile(join(cacheDirectory, "old-b.vtt"), "WEBVTT\n\nadopt-b");
		await writeFile(
			join(cacheDirectory, SUBTITLE_MANIFEST_FILE),
			serializeSubtitleManifest({
				version: 1,
				pathKey: computeSubtitlePathKey(mediaFilePath),
				filePath: mediaFilePath,
				size: stats.size,
				mtimeMs: stats.mtimeMs,
				renditions: [
					{ subtitleId: "old-a", streamIndex: 2, fileName: "old-a.vtt" },
					{ subtitleId: "old-b", streamIndex: 5, fileName: "old-b.vtt" },
				],
			}),
		);

		const context = await createSubtitleAdoptionContext(mediaFilePath);
		const adoptedA = await adoptCachedSubtitleVttFromContext(context, { mediaFilePath, streamIndex: 2, subtitleId: "batch-a" });
		const adoptedB = await adoptCachedSubtitleVttFromContext(context, { mediaFilePath, streamIndex: 5, subtitleId: "batch-b" });

		expect(adoptedA).toBe(subtitleVttPathFor("global", mediaFilePath, "batch-a"));
		expect(adoptedB).toBe(subtitleVttPathFor("global", mediaFilePath, "batch-b"));
		expect(await Bun.file(adoptedA ?? "").text()).toBe("WEBVTT\n\nadopt-a");
		expect(await Bun.file(adoptedB ?? "").text()).toBe("WEBVTT\n\nadopt-b");
	});

	test("returns no adoption from a snapshot whose manifest is corrupt", async () => {
		const outcome = await adoptFromSeededCache(async () => {
			await writeFile(join(cacheDirectory, "old-a.vtt"), "WEBVTT\n\nadopt-a");
			await writeFile(join(cacheDirectory, SUBTITLE_MANIFEST_FILE), "{not-json");
		});

		expect(outcome.adoptedPath).toBeUndefined();
		expect(outcome.destinationExists).toBe(false);
	});

	test("returns no adoption from a snapshot taken when no manifest exists", async () => {
		const outcome = await adoptFromSeededCache(async () => {
			await writeFile(join(cacheDirectory, "old-a.vtt"), "WEBVTT\n\nadopt-a");
		});

		expect(outcome.adoptedPath).toBeUndefined();
		expect(outcome.destinationExists).toBe(false);
	});

	test("reports storage.unavailable when the cache manifest sits on unavailable storage instead of waiting on the mount", async () => {
		await writeCacheForCurrentSource();
		const manifestPath = join(cacheDirectory, SUBTITLE_MANIFEST_FILE);
		const previousPort = getStorageHealthPort();
		registerStorageHealthPort({
			getRootForPath: (path) => (path === manifestPath ? `${manifestPath}-missing-root` : path),
			isRootDegraded: (path) => path === manifestPath,
			recordFailure: () => undefined,
			recordSuccess: () => undefined,
		});

		try {
			await expect(createSubtitleAdoptionContext(mediaFilePath)).rejects.toMatchObject({
				category: "internal",
				code: "storage.unavailable",
			});
		} finally {
			registerStorageHealthPort(previousPort);
		}
	});

	test("does not copy a rendition that links outside the cache directory", async () => {
		const secretPath = join(libraryRoot, "secret.vtt");
		await writeFile(secretPath, "WEBVTT\n\noutside");
		await symlink(secretPath, join(cacheDirectory, "link.vtt"));
		await writeCacheManifest("link.vtt");

		expect(await adoptCachedSubtitleVtt({ mediaFilePath, streamIndex: 2, subtitleId: "new-sub" })).toBeUndefined();
		expect(await Bun.file(subtitleVttPathFor("global", mediaFilePath, "new-sub")).exists()).toBe(false);
	});
});

describe("adoptCachedSubtitleVtt abandoned copy", () => {
	test("an abandoned copy leaves no rendition behind and the next adoption copies it in full", async () => {
		await writeCacheForCurrentSource();
		const context = await createSubtitleAdoptionContext(mediaFilePath);
		const destination = subtitleVttPathFor("global", mediaFilePath, "new-sub");
		const failure = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
		const previousPort = getStorageHealthPort();
		// No circuit breaker in front of the copy, so the abandoned copy and its
		// failed cleanup fail the way they would on a mount that stopped answering.
		registerStorageHealthPort(undefined);
		mockModuleWithRealExports("node:fs/promises", {
			copyFile: async (_from: string, to: string) => {
				await writeFile(to, "partial-");
				throw failure;
			},
			unlink: async (path: string) => {
				if (path.startsWith(cacheDirectory)) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });

				return await realUnlink(path);
			},
		});

		try {
			await expect(adoptCachedSubtitleVttFromContext(context, { mediaFilePath, streamIndex: 2, subtitleId: "new-sub" })).rejects.toBe(
				failure,
			);
			restoreModuleMocks();

			expect(await Bun.file(destination).exists()).toBe(false);
			const adoptedPath = await adoptCachedSubtitleVttFromContext(context, { mediaFilePath, streamIndex: 2, subtitleId: "new-sub" });
			expect(adoptedPath).toBe(destination);
			expect(await Bun.file(destination).text()).toBe("WEBVTT\n\nhello");
		} finally {
			restoreModuleMocks();
			registerStorageHealthPort(previousPort);
		}
	});
});

describe("path key derivation", () => {
	test("hashes the video path once for an adoption context", async () => {
		// Mutation caught: re-hashing at the global directory site (not passing the key) makes this 2;
		// hashing before the sidecar early return makes it 3.
		expect(await countPathHashes(() => createSubtitleAdoptionContext(mediaFilePath))).toBe(1);
	});

	test("hashes the video path once when writing a cache manifest", async () => {
		// Mutation caught: resolving the manifest directory without the computed key makes this 2.
		expect(
			await countPathHashes(() =>
				writeSubtitleCacheManifest(mediaFilePath, [{ subtitleId: "sub-1", streamIndex: 2, fileName: "sub-1.vtt" }], {
					storageMode: "global",
				}),
			),
		).toBe(1);
	});
});

describe("adoptCachedSubtitleVtt on unavailable storage", () => {
	test("skips adoption when the cache destination sits on unavailable storage instead of waiting on the mount", async () => {
		await writeCacheForCurrentSource();
		const context = await createSubtitleAdoptionContext(mediaFilePath);
		const destination = subtitleVttPathFor("global", mediaFilePath, "new-sub");
		const previousPort = getStorageHealthPort();
		// Degraded only through the resolved-root check, so the exists probe and the
		// directory creation still answer; the copy's probe runs the real copy, which
		// the read-only cache directory makes fail the way a dead mount would.
		registerStorageHealthPort({
			getRootForPath: (path) => path,
			isRootDegraded: () => false,
			isRootDegradedForRoot: (root) => root === destination,
			recordFailure: () => undefined,
			recordSuccess: () => undefined,
		});
		await chmod(cacheDirectory, 0o555);

		try {
			expect(await adoptCachedSubtitleVttFromContext(context, { mediaFilePath, streamIndex: 2, subtitleId: "new-sub" })).toBeUndefined();
			expect(await Bun.file(destination).exists()).toBe(false);
		} finally {
			await chmod(cacheDirectory, 0o755);
			registerStorageHealthPort(previousPort);
		}
	});
});
