import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { rejectPluginHook } from "@reelvault/sdk/plugin";
import { sleep, spawn } from "bun";
import { eq } from "drizzle-orm";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { FFmpegBuilder } from "@/integrations/ffmpeg/args/ffmpeg.builder";
import { ffMpegService } from "@/integrations/ffmpeg/ffmpeg.service";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { downloadsRepository } from "@/repositories/downloads/downloads.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { pluginAccessBus } from "@/system/extensions/plugin.access";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { pluginHookBus } from "@/system/extensions/plugin.hooks";
import { CancellationError } from "@/utils/async/cancellation.utils";
import { detach } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { fileExists } from "@/utils/filesystem/file.utils";
import { downloadsProcessWorker } from "@/workers/definitions/downloads/downloads-process.worker";
import { workerService } from "@/workers/worker.service";

import { insertProfilePolicies, selectNotifications } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../tests/helpers/wait.helper";
import { downloadPartialFileName } from "./download-files.utils";
import { downloadDirectoryForPath } from "./download-storage.utils";
import { type DownloadRunContext, loadPendingDownload, runClaimedDownload } from "./download.runner";
import { downloadsService } from "./downloads.service";

type DownloadInsert = typeof schema.downloads.$inferInsert;

const DAY_MS = 24 * 60 * 60 * 1000;
const allowAccess = () => Promise.resolve();

const db = useTestDatabase();
const spies: Array<{ mockRestore(): void }> = [];
const capturedOutputArgs: string[][] = [];
const capturedInputArgs: string[][] = [];

beforeEach(async () => {
	workerService.registry.register(downloadsProcessWorker);
	await seedLibrary();
});

afterEach(() => {
	workerService.registry.unregister(downloadsProcessWorker.id);
	for (const spy of spies.splice(0)) spy.mockRestore();
	removeTreeSync(serverConfig.paths.downloads);
	// The settings store is process-global — never leak overrides into other test files.
	systemSettingsStore.clearRuntimeValues();
});

/** Two profiles, one movie with several media files: one per situation the downloads can be in. */
async function seedLibrary(): Promise<void> {
	const client = db.client();
	await client.insert(schema.users).values({ id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await client.insert(schema.profiles).values([
		{ id: "profile-1", userId: "user-1", name: "Ann" },
		{ id: "profile-2", userId: "user-1", name: "Ben" },
	]);
	await client.insert(schema.libraries).values({ id: "lib-1", name: "Movies", type: "movies" });
	await client.insert(schema.libraryPaths).values([
		{ id: "path-default-media", libraryId: "lib-1", stableKey: "path-default-media", path: "/media" },
		{ id: "path-default-tv", libraryId: "lib-1", stableKey: "path-default-tv", path: "/tv" },
	]);
	await client
		.insert(schema.metadata)
		.values({ id: "meta-1", stableKey: "movie-heat", title: "Heat", type: "movie", releaseDate: "1995-12-15" });
	await client.insert(schema.movies).values({ id: "movie-1", stableKey: "movie-heat", metadataId: "meta-1" });

	const movieFile = { libraryId: "lib-1", metadataId: "meta-1", movieId: "movie-1", size: 1_000, isDefault: false };
	await client.insert(schema.mediaFiles).values([
		{ ...movieFile, id: "file-1", fileName: "My.Movie.mkv", filePath: "/media/movie.mkv", duration: 3_600, isDefault: true },
		{ ...movieFile, id: "file-2", fileName: "Other.mkv", filePath: "/media/other.mkv", duration: 3_600 },
		{ ...movieFile, id: "file-3", fileName: "Third.mkv", filePath: "/media/third.mkv", duration: 3_600 },
		{ ...movieFile, id: "file-bad", fileName: 'Bad:Name?*"<>.mkv', filePath: "/media/bad.mkv", duration: 3_600 },
		{ ...movieFile, id: "file-no-duration", fileName: "Clip.mkv", filePath: "/media/clip.mkv", duration: 0 },
		{ ...movieFile, id: "file-no-path", fileName: "Gone.mkv", filePath: "", duration: 3_600 },
	]);
}

async function seedLibraryPath(
	path: string,
	policies: { path?: "inherit" | "enabled" | "disabled"; library?: "inherit" | "enabled" | "disabled" } = {},
): Promise<void> {
	const client = db.client();
	await client
		.update(schema.libraries)
		.set({ downloadsPolicy: policies.library ?? "inherit" })
		.where(eq(schema.libraries.id, "lib-1"));
	const existing = await client.select({ id: schema.libraryPaths.id }).from(schema.libraryPaths).where(eq(schema.libraryPaths.path, path));
	if (existing.length > 0) {
		await client
			.update(schema.libraryPaths)
			.set({ downloadsPolicy: policies.path ?? null })
			.where(eq(schema.libraryPaths.path, path));

		return;
	}
	await client.insert(schema.libraryPaths).values({
		id: `path-${path}`,
		libraryId: "lib-1",
		stableKey: `path-${path}`,
		path,
		// NULL at path level inherits the library override; "inherit" is a value.
		downloadsPolicy: policies.path,
	});
}

/** A media file no real disk can hold, so the free-disk guard refuses it on any host. */
async function seedHugeFile(): Promise<void> {
	await db.client().insert(schema.mediaFiles).values({
		id: "file-huge",
		libraryId: "lib-1",
		metadataId: "meta-1",
		movieId: "movie-1",
		fileName: "Huge.mkv",
		filePath: "/media/huge.mkv",
		size: 10_000_000_000_000,
		duration: 3_600,
	});
}

async function seedSeason(): Promise<void> {
	const client = db.client();
	await client
		.insert(schema.metadata)
		.values({ id: "show-1", stableKey: "show-heat", title: "Show", type: "tv_show", releaseDate: "2000-01-01" });
	await client.insert(schema.seasons).values([
		{ id: "season-1", stableKey: "show-1-s1", metadataId: "show-1", seasonNumber: 1 },
		{ id: "season-2", stableKey: "show-1-s2", metadataId: "show-1", seasonNumber: 2 },
	]);
	await client.insert(schema.episodes).values([
		{ id: "ep-1", stableKey: "show-1-s1e1", seasonId: "season-1", episodeNumber: 1 },
		{ id: "ep-2", stableKey: "show-1-s1e2", seasonId: "season-1", episodeNumber: 2 },
		{ id: "ep-3", stableKey: "show-1-s2e1", seasonId: "season-2", episodeNumber: 1 },
	]);
	await client.insert(schema.mediaFiles).values([
		{
			id: "ep-file-1",
			libraryId: "lib-1",
			metadataId: "show-1",
			episodeId: "ep-1",
			fileName: "e1.mkv",
			filePath: "/tv/e1.mkv",
			size: 600,
			duration: 1_500,
			isDefault: true,
		},
		{
			id: "ep-file-3",
			libraryId: "lib-1",
			metadataId: "show-1",
			episodeId: "ep-3",
			fileName: "e3.mkv",
			filePath: "/tv/e3.mkv",
			size: 900,
			duration: 1_500,
			isDefault: true,
		},
	]);
}

/** A third playable episode of season-1, after the file-less ep-2. */
async function seedExtraSeasonEpisode(): Promise<void> {
	const client = db.client();
	await client.insert(schema.episodes).values({ id: "ep-4", stableKey: "show-1-s1e3", seasonId: "season-1", episodeNumber: 3 });
	await client.insert(schema.mediaFiles).values({
		id: "ep-file-4",
		libraryId: "lib-1",
		metadataId: "show-1",
		episodeId: "ep-4",
		fileName: "e4.mkv",
		filePath: "/tv/e4.mkv",
		size: 600,
		duration: 1_500,
		isDefault: true,
	});
}

/** The second episode row of the same physical file as `ep-file-1`: a range import owns both. */
async function seedRangeEpisode(): Promise<void> {
	await seedSeason();
	await db.client().insert(schema.mediaFiles).values({
		id: "ep-file-2",
		libraryId: "lib-1",
		metadataId: "show-1",
		episodeId: "ep-2",
		fileName: "e1.mkv",
		filePath: "/tv/e1.mkv",
		size: 600,
		duration: 1_500,
		isDefault: true,
	});
}

async function insertDownload(values: Partial<DownloadInsert> & Pick<DownloadInsert, "id">): Promise<void> {
	await db
		.client()
		.insert(schema.downloads)
		.values({ profileId: "profile-1", mediaFileId: "file-1", ...values });
}

/** The route's file chain: read the owned row once, then resolve its finished file from that row. */
async function resolveOwnedFile(jobId: string, profileId: string): Promise<{ fileName: string; blob: Blob }> {
	return await downloadsService.resolveFileForRow(await downloadsService.ownedDownloadForProfile(jobId, profileId));
}

/** `count` waiting rows over distinct files, seeded directly so the waiting cap is already met. */
async function seedWaitingDownloads(profileId: string, count: number): Promise<void> {
	await db
		.client()
		.insert(schema.mediaFiles)
		.values(
			Array.from({ length: count }, (_, index) => ({
				id: `file-waiting-${index}`,
				libraryId: "lib-1",
				metadataId: "meta-1",
				movieId: "movie-1",
				fileName: `Waiting${index}.mkv`,
				filePath: `/media/waiting-${index}.mkv`,
				size: 1_000,
				duration: 3_600,
			})),
		);
	await db
		.client()
		.insert(schema.downloads)
		.values(
			Array.from({ length: count }, (_, index) => ({
				id: `waiting-${index}`,
				profileId,
				mediaFileId: `file-waiting-${index}`,
				status: "pending" as const,
			})),
		);
}

function daysAgo(days: number): Date {
	return new Date(Date.now() - days * DAY_MS);
}

function artifactPath(downloadId: string, fileName: string): string {
	return join(serverConfig.paths.downloads, downloadId, fileName);
}

// New downloads are keyed by source path + quality, never by their row id.
const MOVIE_PATH_KEY = "2fbe707d07870b25e4d11c15107542d2cda6e52751f451a5147dd4fb7b820b6f";

function processedArtifactPath(fileName: string): string {
	return join(serverConfig.paths.downloads, "by-path", MOVIE_PATH_KEY.slice(0, 2), MOVIE_PATH_KEY, "720p-mobile", fileName);
}

/**
 * Stands in for the ffmpeg process only. Like the real ffmpeg invoked without
 * `-y`, it refuses to write over a file that already sits at the output path
 * (exit 239, "already exists"). Otherwise `onRun` writes the artifact (or
 * changes the row) while the process runs; the process then exits with `exitCode`.
 */
function fakeFfmpeg(exitCode: number | null, onRun?: (outputPath: string) => Promise<void> | void): void {
	class FakeBuilder extends FFmpegBuilder {
		private exitHandler: Parameters<FFmpegBuilder["onExit"]>[0] | undefined;
		override input() {
			return this;
		}
		override inputArgs(args: string[]) {
			capturedInputArgs.push([...args]);

			return this;
		}
		override outputArgs(args: string[]) {
			capturedOutputArgs.push([...args]);

			return this;
		}
		override onProgress() {
			return this;
		}
		override onExit(handler: NonNullable<Parameters<FFmpegBuilder["onExit"]>[0]>) {
			this.exitHandler = handler;

			return this;
		}
		override run(outputPath: string) {
			const exitHandler = this.exitHandler;
			const proc = spawn({ cmd: ["true"], stdout: "ignore", stderr: "pipe" });
			detach(
				(async () => {
					if (existsSync(outputPath)) {
						exitHandler?.(proc, 239, null);
						return;
					}

					await onRun?.(outputPath);
					exitHandler?.(proc, exitCode, null);
				})(),
			);

			return proc;
		}
	}

	spies.push(spyOn(ffMpegService, "create").mockImplementation(() => new FakeBuilder()));
}

/** Like `fakeFfmpeg`, but emits the given ffmpeg progress times before writing the artifact and exiting 0. */
function fakeFfmpegWithProgress(times: string[]): void {
	class FakeBuilder extends FFmpegBuilder {
		private progressHandler: Parameters<FFmpegBuilder["onProgress"]>[0] | undefined;
		private exitHandler: Parameters<FFmpegBuilder["onExit"]>[0] | undefined;
		override input() {
			return this;
		}
		override outputArgs() {
			return this;
		}
		override onProgress(handler: NonNullable<Parameters<FFmpegBuilder["onProgress"]>[0]>) {
			this.progressHandler = handler;

			return this;
		}
		override onExit(handler: NonNullable<Parameters<FFmpegBuilder["onExit"]>[0]>) {
			this.exitHandler = handler;

			return this;
		}
		override run(outputPath: string) {
			const progressHandler = this.progressHandler;
			const exitHandler = this.exitHandler;
			const proc = spawn({ cmd: ["true"], stdout: "ignore", stderr: "pipe" });
			detach(
				(async () => {
					for (const time of times) {
						progressHandler?.({ frame: 0, fps: 0, time, speed: "0x" });
						await sleep(25);
					}
					writeFileSync(outputPath, "video-bytes");
					exitHandler?.(proc, 0, null);
				})(),
			);

			return proc;
		}
	}

	spies.push(spyOn(ffMpegService, "create").mockImplementation(() => new FakeBuilder()));
}

describe("DownloadsService.prepare", () => {
	test("refuses every request while downloads are disabled on the server", async () => {
		systemSettingsStore.setRuntimeValue("downloads.enabled", false);

		await expect(downloadsService.prepare("profile-1", "file-1")).rejects.toMatchObject({
			code: "downloads.disabled",
			category: "forbidden",
		});
		expect(await downloadsRepository.findByProfile("profile-1")).toEqual([]);
	});

	test.each([
		{ reason: "without a profile", profileId: undefined, mediaFileId: "file-1", code: "auth.profile_required" },
		{ reason: "with a blank media file id", profileId: "profile-1", mediaFileId: "  ", code: "downloads.media_file_required" },
	])("refuses a request $reason", async ({ profileId, mediaFileId, code }) => {
		await expect(downloadsService.prepare(profileId, mediaFileId)).rejects.toMatchObject({ code });
		expect(await downloadsRepository.findByProfile("profile-1")).toEqual([]);
	});

	test("refuses a media file that is not in the library", async () => {
		await expect(downloadsService.prepare("profile-1", "file-missing")).rejects.toMatchObject({
			code: "entity.not_found",
			category: "not_found",
			params: { entityType: "MediaFile", entityId: "file-missing" },
		});
	});

	test("needs a known duration for transcoded qualities, but not for the original", async () => {
		await expect(downloadsService.prepare("profile-1", "file-no-duration")).rejects.toMatchObject({
			code: "downloads.duration_unknown",
			category: "validation",
		});

		const original = await downloadsService.prepare("profile-1", "file-no-duration", "original");

		expect(original.quality).toBe("original");
	});

	test("refuses a second copy while the profile already has one running or waiting", async () => {
		await downloadsService.prepare("profile-1", "file-1");

		await expect(downloadsService.prepare("profile-1", "file-1")).rejects.toMatchObject({
			code: "downloads.in_progress",
			category: "conflict",
		});
		expect(await downloadsRepository.findByProfile("profile-1")).toHaveLength(1);
	});

	test("refuses a request once the profile has too many downloads waiting", async () => {
		const queuedFiles = Array.from({ length: 200 }, (_, index) => ({
			id: `file-queued-${index}`,
			libraryId: "lib-1",
			metadataId: "meta-1",
			movieId: "movie-1",
			fileName: `Queued${index}.mkv`,
			filePath: `/media/queued-${index}.mkv`,
			size: 1_000,
			duration: 3_600,
		}));
		await db.client().insert(schema.mediaFiles).values(queuedFiles);
		await db
			.client()
			.insert(schema.downloads)
			.values(
				Array.from({ length: 200 }, (_, index) => ({
					id: `queued-${index}`,
					profileId: "profile-1",
					mediaFileId: `file-queued-${index}`,
					status: "pending" as const,
				})),
			);

		await expect(downloadsService.prepare("profile-1", "file-2")).rejects.toMatchObject({
			code: "downloads.queue_full",
			category: "conflict",
		});
	});

	test("refuses a request that would exceed the profile's storage quota", async () => {
		await insertDownload({ id: "dl-done", status: "completed", sizeBytes: 100, fileName: "done.mp4" });
		systemSettingsStore.setRuntimeValue("downloads.maxStorageBytesPerProfile", 100);

		await expect(downloadsService.prepare("profile-1", "file-1")).rejects.toMatchObject({
			code: "downloads.quota_exceeded",
			category: "conflict",
		});
	});

	test("keeps a request waiting, not started, while the profile has no free running slot", async () => {
		systemSettingsStore.setRuntimeValue("downloads.maxConcurrentPerProfile", 1);
		await insertDownload({ id: "dl-running", status: "processing", mediaFileId: "file-3" });

		const view = await downloadsService.prepare("profile-1", "file-1");

		expect(view.status).toBe("pending");
		expect(await workerService.findActiveItem(downloadsProcessWorker.id, view.id)).toBeUndefined();
	});

	test("queues a pending row without a worker item when the caller defers promotion", async () => {
		const view = await downloadsService.prepare("profile-1", "file-1", undefined, undefined, { promote: false });

		expect(view).toMatchObject({ mediaFileId: "file-1", status: "pending" });
		expect(await downloadsRepository.findById(view.id)).toMatchObject({ mediaFileId: "file-1", quality: "720p-mobile", status: "pending" });
		expect(await workerService.findActiveItem(downloadsProcessWorker.id, view.id)).toBeUndefined();
	});

	test("falls back to the default quality for an unknown value and queues the job", async () => {
		const view = await downloadsService.prepare("profile-1", "file-1", "8k-ultra");

		expect(view.quality).toBe("720p-mobile");
		expect(await workerService.findActiveItem(downloadsProcessWorker.id, view.id)).toMatchObject({ id: expect.any(String) });
	});

	test("refuses a second active download of the same title and quality for another profile", async () => {
		const first = await downloadsService.prepare("profile-1", "file-1");

		await expect(downloadsService.prepare("profile-2", "file-1")).rejects.toMatchObject({
			code: "downloads.in_progress",
			category: "conflict",
		});
		expect(await downloadsRepository.findById(first.id)).toMatchObject({ status: "pending" });
		expect(await downloadsRepository.findByProfile("profile-2")).toEqual([]);
	});
});

describe("DownloadsService quota reservations", () => {
	test("refuses a download whose source size exceeds the free quota before anything is written", async () => {
		systemSettingsStore.setRuntimeValue("downloads.maxStorageBytesPerProfile", 500);

		await expect(downloadsService.prepare("profile-1", "file-1")).rejects.toMatchObject({
			code: "downloads.quota_exceeded",
			category: "conflict",
			params: { maxBytes: 500, usedBytes: 0, reservedBytes: 1_000 },
		});
		expect(await downloadsRepository.findByProfile("profile-1")).toEqual([]);
		expect(await fileExists(join(serverConfig.paths.downloads, "by-path"))).toBe(false);
	});

	test("counts a waiting download against the quota and releases it when the download fails", async () => {
		systemSettingsStore.setRuntimeValue("downloads.maxStorageBytesPerProfile", 1_500);
		const first = await downloadsService.prepare("profile-1", "file-1");

		expect(await downloadsRepository.findById(first.id)).toMatchObject({ status: "pending", sizeBytes: 1_000 });
		await expect(downloadsService.prepare("profile-1", "file-2")).rejects.toMatchObject({
			code: "downloads.quota_exceeded",
			category: "conflict",
			params: { maxBytes: 1_500, usedBytes: 1_000, reservedBytes: 1_000 },
		});

		fakeFfmpeg(1, (outputPath) => writeFileSync(outputPath, "partial"));
		await downloadsService.process(first.id);
		expect(await downloadsRepository.findById(first.id)).toMatchObject({ status: "failed", errorText: "download.ffmpeg_failed" });

		const second = await downloadsService.prepare("profile-1", "file-2");

		expect(second).toMatchObject({ mediaFileId: "file-2", status: "pending" });
		expect((await downloadsService.list("profile-1")).quota).toEqual({ maxBytes: 1_500, usedBytes: 1_000 });
	});

	test("releases a waiting download's reservation when it is cancelled", async () => {
		systemSettingsStore.setRuntimeValue("downloads.maxStorageBytesPerProfile", 1_500);
		const first = await downloadsService.prepare("profile-1", "file-1");

		await downloadsService.cancelForProfile(first.id, "profile-1");
		const second = await downloadsService.prepare("profile-1", "file-2");

		expect(await downloadsRepository.findById(first.id)).toMatchObject({ status: "cancelled" });
		expect(second).toMatchObject({ mediaFileId: "file-2", status: "pending" });
		expect((await downloadsService.list("profile-1")).quota).toEqual({ maxBytes: 1_500, usedBytes: 1_000 });
	});

	test("lets only one of three concurrent downloads reserve past the quota", async () => {
		systemSettingsStore.setRuntimeValue("downloads.maxStorageBytesPerProfile", 1_500);

		const results = await Promise.allSettled([
			downloadsService.prepare("profile-1", "file-1"),
			downloadsService.prepare("profile-1", "file-2"),
			downloadsService.prepare("profile-1", "file-3"),
		]);

		const outcomes = results.map((result) =>
			result.status === "rejected" ? `${result.reason.category}/${result.reason.code}` : "fulfilled",
		);

		expect(outcomes.toSorted()).toEqual(["conflict/downloads.quota_exceeded", "conflict/downloads.quota_exceeded", "fulfilled"]);
		expect((await downloadsRepository.findByProfile("profile-1")).map((row) => row.sizeBytes)).toEqual([1_000]);
		expect((await downloadsService.list("profile-1")).quota).toEqual({ maxBytes: 1_500, usedBytes: 1_000 });
	});

	test("completes a download at its real artifact size once the reservation is spent", async () => {
		systemSettingsStore.setRuntimeValue("downloads.maxStorageBytesPerProfile", 1_005);
		const view = await downloadsService.prepare("profile-1", "file-1");
		fakeFfmpeg(0, (outputPath) => writeFileSync(outputPath, "video-bytes"));

		await downloadsService.process(view.id);

		expect(await downloadsRepository.findById(view.id)).toMatchObject({ status: "completed", sizeBytes: 11 });
		expect((await downloadsService.list("profile-1")).quota).toEqual({ maxBytes: 1_005, usedBytes: 11 });
		expect(await fileExists(processedArtifactPath("My.Movie.720p-mobile.mp4"))).toBe(true);
	});
});

describe("DownloadsService disk space", () => {
	test("refuses a download the downloads disk cannot hold before anything is written", async () => {
		await seedHugeFile();

		await expect(downloadsService.prepare("profile-1", "file-huge")).rejects.toMatchObject({
			code: "downloads.disk_space_low",
			category: "conflict",
			params: { reservedBytes: 10_000_000_000_000, minimumFreeBytes: 1_073_741_824 },
		});
		expect(await downloadsRepository.findByProfile("profile-1")).toEqual([]);
		expect(await fileExists(join(serverConfig.paths.downloads, "by-path"))).toBe(false);
	});
});

const SHARED_FILE_NAME = "My.Movie.720p-mobile.mp4";
const SHARED_BYTES = "video-bytes";

async function shareMovieArtifact(): Promise<{ firstId: string; secondId: string }> {
	const first = await downloadsService.prepare("profile-1", "file-1");
	fakeFfmpeg(0, (outputPath) => writeFileSync(outputPath, SHARED_BYTES));
	await downloadsService.process(first.id);
	const second = await downloadsService.prepare("profile-2", "file-1");

	return { firstId: first.id, secondId: second.id };
}

describe("DownloadsService shared artifacts", () => {
	test("gives both profiles a completed row over one artifact", async () => {
		const { firstId, secondId } = await shareMovieArtifact();

		expect(await downloadsRepository.findById(firstId)).toMatchObject({
			status: "completed",
			fileName: SHARED_FILE_NAME,
			sizeBytes: SHARED_BYTES.length,
		});
		expect(await downloadsRepository.findById(secondId)).toMatchObject({
			status: "completed",
			fileName: SHARED_FILE_NAME,
			sizeBytes: SHARED_BYTES.length,
		});
		expect(await fileExists(processedArtifactPath(SHARED_FILE_NAME))).toBe(true);

		const [firstFile, secondFile] = await Promise.all([resolveOwnedFile(firstId, "profile-1"), resolveOwnedFile(secondId, "profile-2")]);
		expect(await firstFile.blob.text()).toBe(SHARED_BYTES);
		expect(await secondFile.blob.text()).toBe(SHARED_BYTES);
	});

	test("keeps the shared artifact while another profile's completed download still serves it", async () => {
		const { firstId, secondId } = await shareMovieArtifact();

		await downloadsService.deleteForProfile(firstId, "profile-1");

		expect(await downloadsRepository.findById(firstId)).toBeUndefined();
		expect(await fileExists(processedArtifactPath(SHARED_FILE_NAME))).toBe(true);
		const file = await resolveOwnedFile(secondId, "profile-2");
		expect(await file.blob.text()).toBe(SHARED_BYTES);
	});

	test("refuses a second active download of another episode in the same range file", async () => {
		await seedRangeEpisode();
		const first = await downloadsService.prepare("profile-1", "ep-file-1");

		await expect(downloadsService.prepare("profile-2", "ep-file-2")).rejects.toMatchObject({
			code: "downloads.in_progress",
			category: "conflict",
		});
		expect(await downloadsRepository.findById(first.id)).toMatchObject({ status: "pending" });
		expect(await downloadsRepository.findByProfile("profile-2")).toEqual([]);
	});

	test("shares one artifact between two episodes of the same range file", async () => {
		await seedRangeEpisode();
		const first = await downloadsService.prepare("profile-1", "ep-file-1");
		fakeFfmpeg(0, (outputPath) => writeFileSync(outputPath, SHARED_BYTES));
		await downloadsService.process(first.id);

		const second = await downloadsService.prepare("profile-2", "ep-file-2");

		expect(await downloadsRepository.findById(first.id)).toMatchObject({
			status: "completed",
			fileName: "e1.720p-mobile.mp4",
		});
		expect(await downloadsRepository.findById(second.id)).toMatchObject({
			status: "completed",
			fileName: "e1.720p-mobile.mp4",
		});
		const [firstFile, secondFile] = await Promise.all([resolveOwnedFile(first.id, "profile-1"), resolveOwnedFile(second.id, "profile-2")]);
		expect(await firstFile.blob.text()).toBe(SHARED_BYTES);
		expect(await secondFile.blob.text()).toBe(SHARED_BYTES);

		await downloadsService.deleteForProfile(first.id, "profile-1");
		const remaining = await resolveOwnedFile(second.id, "profile-2");
		expect(await remaining.blob.text()).toBe(SHARED_BYTES);
	});
});

describe("DownloadsService concurrent prepares", () => {
	test("creates one download when the same profile prepares the same file twice at once", async () => {
		const results = await Promise.allSettled([
			downloadsService.prepare("profile-1", "file-1"),
			downloadsService.prepare("profile-1", "file-1"),
		]);

		const outcomes = results.map((result) =>
			result.status === "rejected" ? `${result.reason.category}/${result.reason.code}` : "fulfilled",
		);

		expect(outcomes.toSorted()).toEqual(["conflict/downloads.in_progress", "fulfilled"]);
		const rows = await downloadsRepository.findByProfile("profile-1");
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			profileId: "profile-1",
			mediaFileId: "file-1",
			quality: "720p-mobile",
			status: "pending",
			sizeBytes: 1_000,
		});
	});

	test("starts one download when two profiles prepare the same file at once", async () => {
		const results = await Promise.allSettled([
			downloadsService.prepare("profile-1", "file-1"),
			downloadsService.prepare("profile-2", "file-1"),
		]);

		const outcomes = results.map((result) =>
			result.status === "rejected" ? `${result.reason.category}/${result.reason.code}` : "fulfilled",
		);

		expect(outcomes.toSorted()).toEqual(["conflict/downloads.in_progress", "fulfilled"]);
		const rows = [...(await downloadsRepository.findByProfile("profile-1")), ...(await downloadsRepository.findByProfile("profile-2"))];
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ mediaFileId: "file-1", quality: "720p-mobile", status: "pending", sizeBytes: 1_000 });
	});
});

describe("DownloadsService concurrent shares", () => {
	test("gives two profiles preparing at once a completed row each over the one shared artifact", async () => {
		const first = await downloadsService.prepare("profile-1", "file-1");
		fakeFfmpeg(0, (outputPath) => writeFileSync(outputPath, SHARED_BYTES));
		await downloadsService.process(first.id);
		await db.client().insert(schema.profiles).values({ id: "profile-3", userId: "user-1", name: "Cat" });

		const [second, third] = await Promise.all([
			downloadsService.prepare("profile-2", "file-1"),
			downloadsService.prepare("profile-3", "file-1"),
		]);

		expect(second.status).toBe("completed");
		expect(third.status).toBe("completed");
		expect(await downloadsRepository.findById(second.id)).toMatchObject({
			status: "completed",
			fileName: SHARED_FILE_NAME,
			sizeBytes: SHARED_BYTES.length,
		});
		expect(await downloadsRepository.findById(third.id)).toMatchObject({
			status: "completed",
			fileName: SHARED_FILE_NAME,
			sizeBytes: SHARED_BYTES.length,
		});
		const [secondFile, thirdFile] = await Promise.all([resolveOwnedFile(second.id, "profile-2"), resolveOwnedFile(third.id, "profile-3")]);
		expect(await secondFile.blob.text()).toBe(SHARED_BYTES);
		expect(await thirdFile.blob.text()).toBe(SHARED_BYTES);
	});

	test("queues a fresh download instead of a completed row over a removed file when a share races the last owner's delete", async () => {
		const first = await downloadsService.prepare("profile-1", "file-1");
		fakeFfmpeg(0, (outputPath) => writeFileSync(outputPath, SHARED_BYTES));
		await downloadsService.process(first.id);

		// Hold the delete between its last-reference decision and the file removal, and hold the share at the
		// queue hook until the delete reaches that point: the share must then wait for the removal instead of
		// inserting a completed row over the file. Both operations start before either gate is released.
		const originalHasOther = downloadsRepository.hasOtherCompletedByMediaAndQuality;
		let releaseDelete: () => void = () => undefined;
		const deleteGate = new Promise<void>((resolve) => {
			releaseDelete = resolve;
		});
		let decisionReached = false;
		spies.push(
			spyOn(downloadsRepository, "hasOtherCompletedByMediaAndQuality").mockImplementation(async (mediaFileId, quality, downloadId) => {
				const result = await originalHasOther(mediaFileId, quality, downloadId);
				decisionReached = true;
				await deleteGate;

				return result;
			}),
		);
		let releaseShare: () => void = () => undefined;
		const shareGate = new Promise<void>((resolve) => {
			releaseShare = resolve;
		});
		const unsubscribe = pluginHookBus.register("race-test-plugin", "beforeDownloadQueue", async () => {
			await shareGate;
		});

		const sharing = downloadsService.prepare("profile-2", "file-1");
		const deletion = downloadsService.deleteForProfile(first.id, "profile-1");
		await waitFor(() => decisionReached);
		releaseShare();
		try {
			await waitFor(async () => (await downloadsRepository.findByProfile("profile-2")).some((row) => row.status === "completed"), 250);
		} catch {
			// The share waited for the delete's lock instead of inserting; releasing the gate lets both finish.
		}
		releaseDelete();
		const [shareResult, deleteResult] = await Promise.allSettled([sharing, deletion]);
		unsubscribe();

		expect(deleteResult.status).toBe("fulfilled");
		expect(shareResult.status).toBe("fulfilled");
		if (shareResult.status !== "fulfilled") throw new Error("Expected the racing share to queue a download");
		expect(shareResult.value.status).toBe("pending");
		expect(await downloadsRepository.findById(first.id)).toBeUndefined();
		const rows = await downloadsRepository.findByProfile("profile-2");
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			profileId: "profile-2",
			mediaFileId: "file-1",
			quality: "720p-mobile",
			status: "pending",
			sizeBytes: 1_000,
		});
		expect(await fileExists(processedArtifactPath(SHARED_FILE_NAME))).toBe(false);
	});
});

describe("DownloadsService.prepare outcome order", () => {
	test("returns the queued job with its title id, unpinned and no download link", async () => {
		const view = await downloadsService.prepare("profile-1", "file-1", undefined, undefined, { promote: false });

		expect(view.metadataId).toBe("meta-1");
		expect(view.pinned).toBe(false);
		expect(view.sizeBytes).toBeNull();
		expect(view.downloadUrl).toBeNull();
		expect(view.errorCode).toBeNull();
		expect(view.status).toBe("pending");
	});

	test("returns the shared completed job with its title id, unpinned and its artifact size", async () => {
		const first = await downloadsService.prepare("profile-1", "file-1");
		fakeFfmpeg(0, (outputPath) => writeFileSync(outputPath, "video-bytes"));
		await downloadsService.process(first.id);

		const second = await downloadsService.prepare("profile-2", "file-1");

		expect(second.metadataId).toBe("meta-1");
		expect(second.pinned).toBe(false);
		expect(second.sizeBytes).toBe(11);
		expect(second.downloadUrl).toBe(`/v1/me/downloads/${second.id}/file`);
		expect(second.status).toBe("completed");
	});

	test("refuses an active duplicate ahead of the waiting cap", async () => {
		await seedWaitingDownloads("profile-1", 200);
		await insertDownload({ id: "dl-active", status: "pending" });

		await expect(downloadsService.prepare("profile-1", "file-1")).rejects.toMatchObject({
			code: "downloads.in_progress",
			category: "conflict",
		});
	});

	test("refuses a full waiting queue ahead of reusing a shared artifact", async () => {
		await shareMovieArtifact();
		await seedWaitingDownloads("profile-2", 200);

		await expect(downloadsService.prepare("profile-2", "file-1")).rejects.toMatchObject({
			code: "downloads.queue_full",
			category: "conflict",
		});
	});

	test("refuses a download the disk cannot hold ahead of the storage quota", async () => {
		await seedHugeFile();
		systemSettingsStore.setRuntimeValue("downloads.maxStorageBytesPerProfile", 100);

		await expect(downloadsService.prepare("profile-1", "file-huge")).rejects.toMatchObject({
			code: "downloads.disk_space_low",
			category: "conflict",
			params: { reservedBytes: 10_000_000_000_000, minimumFreeBytes: 1_073_741_824 },
		});
	});

	test("refuses an active duplicate ahead of the disk guard", async () => {
		await seedHugeFile();
		await insertDownload({ id: "dl-huge-active", status: "pending", mediaFileId: "file-huge" });

		await expect(downloadsService.prepare("profile-1", "file-huge")).rejects.toMatchObject({
			code: "downloads.in_progress",
			category: "conflict",
		});
	});
});

const FRESH_BYTES = "fresh-video-bytes";
const SOURCE_MTIME_MS = 1_700_000_000_000;
const REPLACED_MTIME_MS = 1_700_000_060_000;

async function recordSourceFile(sourcePath: string, sizeBytes: number, mtimeMs: number): Promise<void> {
	await db
		.client()
		.update(schema.mediaFiles)
		.set({ filePath: sourcePath, size: sizeBytes, sourceMtimeMs: mtimeMs })
		.where(eq(schema.mediaFiles.id, "file-1"));
}

/** A real library file on disk, recorded in the library row exactly as a scan would leave it. */
async function seedRealSourceFile(): Promise<string> {
	const sourcePath = join(serverConfig.paths.downloads, "library", "My.Movie.mkv");
	mkdirSync(dirname(sourcePath), { recursive: true });
	writeFileSync(sourcePath, "x".repeat(1_000));
	const stamp = new Date(SOURCE_MTIME_MS);
	utimesSync(sourcePath, stamp, stamp);
	await recordSourceFile(sourcePath, 1_000, SOURCE_MTIME_MS);
	await db
		.client()
		.insert(schema.libraryPaths)
		.values({
			id: "path-real-source",
			libraryId: "lib-1",
			stableKey: "path-real-source",
			path: dirname(sourcePath),
		});

	return sourcePath;
}

/** Replaces the library file in place and records the replacement as a scan would. */
async function replaceSourceFile(sourcePath: string, sizeBytes: number, mtimeMs: number): Promise<void> {
	writeFileSync(sourcePath, "y".repeat(sizeBytes));
	const stamp = new Date(mtimeMs);
	utimesSync(sourcePath, stamp, stamp);
	await recordSourceFile(sourcePath, sizeBytes, mtimeMs);
}

describe("DownloadsService shared artifact freshness", () => {
	test("reuses the shared artifact when the source file is unchanged since the download was made", async () => {
		await seedRealSourceFile();
		const first = await downloadsService.prepare("profile-1", "file-1");
		fakeFfmpeg(0, (outputPath) => writeFileSync(outputPath, SHARED_BYTES));
		await downloadsService.process(first.id);

		const second = await downloadsService.prepare("profile-2", "file-1");

		expect(second.status).toBe("completed");
		expect(await downloadsRepository.findById(second.id)).toMatchObject({
			status: "completed",
			fileName: SHARED_FILE_NAME,
			sizeBytes: 11,
		});
		const file = await resolveOwnedFile(second.id, "profile-2");
		expect(await file.blob.text()).toBe(SHARED_BYTES);
	});

	test("transcodes from the replaced source instead of reusing the shared artifact when its size changed", async () => {
		const sourcePath = await seedRealSourceFile();
		const first = await downloadsService.prepare("profile-1", "file-1");
		let artifactBytes = SHARED_BYTES;
		fakeFfmpeg(0, (outputPath) => writeFileSync(outputPath, artifactBytes));
		await downloadsService.process(first.id);
		await replaceSourceFile(sourcePath, 2_000, SOURCE_MTIME_MS);

		const second = await downloadsService.prepare("profile-2", "file-1");

		expect(second.status).toBe("pending");
		expect(await downloadsRepository.findById(second.id)).toMatchObject({ status: "pending", sizeBytes: 2_000 });

		artifactBytes = FRESH_BYTES;
		await downloadsService.process(second.id);

		expect(await downloadsRepository.findById(second.id)).toMatchObject({
			status: "completed",
			fileName: SHARED_FILE_NAME,
			sizeBytes: 17,
		});
		const file = await resolveOwnedFile(second.id, "profile-2");
		expect(await file.blob.text()).toBe("fresh-video-bytes");
	});

	test("transcodes from the replaced source instead of reusing the shared artifact when only its mtime changed", async () => {
		const sourcePath = await seedRealSourceFile();
		const first = await downloadsService.prepare("profile-1", "file-1");
		let artifactBytes = SHARED_BYTES;
		fakeFfmpeg(0, (outputPath) => writeFileSync(outputPath, artifactBytes));
		await downloadsService.process(first.id);
		await replaceSourceFile(sourcePath, 1_000, REPLACED_MTIME_MS);

		const second = await downloadsService.prepare("profile-2", "file-1");

		expect(second.status).toBe("pending");
		expect(await downloadsRepository.findById(second.id)).toMatchObject({ status: "pending", sizeBytes: 1_000 });

		artifactBytes = FRESH_BYTES;
		await downloadsService.process(second.id);

		expect(await downloadsRepository.findById(second.id)).toMatchObject({
			status: "completed",
			fileName: SHARED_FILE_NAME,
			sizeBytes: 17,
		});
		const file = await resolveOwnedFile(second.id, "profile-2");
		expect(await file.blob.text()).toBe("fresh-video-bytes");
	});

	test("transcodes from the replaced source instead of reusing the shared artifact when only the stored mtime changed and the file itself cannot be stat'ed", async () => {
		const sourcePath = await seedRealSourceFile();
		const first = await downloadsService.prepare("profile-1", "file-1");
		fakeFfmpeg(0, (outputPath) => writeFileSync(outputPath, SHARED_BYTES));
		await downloadsService.process(first.id);
		// The file is gone, so only the stored row can prove the source changed: same size, new mtime.
		rmSync(sourcePath);
		await recordSourceFile(sourcePath, 1_000, REPLACED_MTIME_MS);

		const second = await downloadsService.prepare("profile-2", "file-1");

		expect(second.status).toBe("pending");
		expect(await downloadsRepository.findById(second.id)).toMatchObject({ status: "pending", sizeBytes: 1_000 });
	});

	test("keeps the stale shared artifact while another completed download still serves it", async () => {
		const sourcePath = await seedRealSourceFile();
		const first = await downloadsService.prepare("profile-1", "file-1");
		fakeFfmpeg(0, (outputPath) => writeFileSync(outputPath, SHARED_BYTES));
		await downloadsService.process(first.id);
		await insertDownload({ id: "dl-other", status: "completed", sizeBytes: 11, fileName: SHARED_FILE_NAME });
		await replaceSourceFile(sourcePath, 2_000, SOURCE_MTIME_MS);

		const second = await downloadsService.prepare("profile-2", "file-1");

		expect(second.status).toBe("pending");
		expect(await downloadsRepository.findById(second.id)).toMatchObject({ status: "pending", sizeBytes: 2_000 });
		expect(await fileExists(join(downloadDirectoryForPath(sourcePath, "720p-mobile"), SHARED_FILE_NAME))).toBe(true);
		const file = await resolveOwnedFile(first.id, "profile-1");
		expect(await file.blob.text()).toBe(SHARED_BYTES);
	});
});

describe("DownloadsService shared artifact cleanup", () => {
	test("keeps the shared artifact and its bytes when a cancelled run shares it with a completed row", async () => {
		await insertDownload({ id: "dl-done", status: "completed", sizeBytes: SHARED_BYTES.length, fileName: SHARED_FILE_NAME });
		await insertDownload({ id: "dl-run", status: "pending", profileId: "profile-2" });
		mkdirSync(join(serverConfig.paths.downloads, "by-path", MOVIE_PATH_KEY.slice(0, 2), MOVIE_PATH_KEY, "720p-mobile"), {
			recursive: true,
		});
		writeFileSync(processedArtifactPath(SHARED_FILE_NAME), SHARED_BYTES);
		fakeFfmpeg(0, async (outputPath) => {
			writeFileSync(outputPath, "partial");
			await downloadsRepository.update("dl-run", { status: "cancelled" });
		});

		await downloadsService.process("dl-run");

		expect(await downloadsRepository.findById("dl-run")).toMatchObject({ status: "cancelled" });
		expect(await fileExists(processedArtifactPath(SHARED_FILE_NAME))).toBe(true);
		const file = await resolveOwnedFile("dl-done", "profile-1");
		expect(file.fileName).toBe(SHARED_FILE_NAME);
		expect(await file.blob.text()).toBe(SHARED_BYTES);
	});

	test("keeps the shared artifact when a cancelled stale row is removed", async () => {
		await insertDownload({ id: "dl-done", status: "completed", sizeBytes: SHARED_BYTES.length, fileName: SHARED_FILE_NAME });
		await insertDownload({
			id: "dl-stale",
			status: "failed",
			profileId: "profile-2",
			fileName: SHARED_FILE_NAME,
		});
		mkdirSync(join(serverConfig.paths.downloads, "by-path", MOVIE_PATH_KEY.slice(0, 2), MOVIE_PATH_KEY, "720p-mobile"), {
			recursive: true,
		});
		writeFileSync(processedArtifactPath(SHARED_FILE_NAME), SHARED_BYTES);

		await downloadsService.cancelForProfile("dl-stale", "profile-2");

		expect(await downloadsRepository.findById("dl-stale")).toMatchObject({ status: "cancelled" });
		expect(await fileExists(processedArtifactPath(SHARED_FILE_NAME))).toBe(true);
		const file = await resolveOwnedFile("dl-done", "profile-1");
		expect(await file.blob.text()).toBe(SHARED_BYTES);
	});

	test("removes the shared artifact when the last completed download is deleted", async () => {
		const { firstId, secondId } = await shareMovieArtifact();

		await downloadsService.deleteForProfile(firstId, "profile-1");
		await downloadsService.deleteForProfile(secondId, "profile-2");

		expect(await fileExists(processedArtifactPath(SHARED_FILE_NAME))).toBe(false);
		expect(await downloadsRepository.findByProfile("profile-1")).toEqual([]);
		expect(await downloadsRepository.findByProfile("profile-2")).toEqual([]);
	});

	test("retention keeps an artifact that a recent completed download still serves", async () => {
		systemSettingsStore.setRuntimeValue("downloads.retentionDays", 14);
		await insertDownload({
			id: "dl-old",
			status: "completed",
			sizeBytes: SHARED_BYTES.length,
			fileName: SHARED_FILE_NAME,
			updatedAt: daysAgo(30),
		});
		await insertDownload({
			id: "dl-recent",
			status: "completed",
			profileId: "profile-2",
			sizeBytes: SHARED_BYTES.length,
			fileName: SHARED_FILE_NAME,
			updatedAt: new Date(),
		});
		mkdirSync(join(serverConfig.paths.downloads, "by-path", MOVIE_PATH_KEY.slice(0, 2), MOVIE_PATH_KEY, "720p-mobile"), {
			recursive: true,
		});
		writeFileSync(processedArtifactPath(SHARED_FILE_NAME), SHARED_BYTES);

		expect(await downloadsService.sweepExpired()).toEqual({ removed: 1 });

		expect(await downloadsRepository.findById("dl-old")).toBeUndefined();
		expect(await downloadsRepository.findById("dl-recent")).toMatchObject({ id: "dl-recent", status: "completed" });
		expect(await fileExists(processedArtifactPath(SHARED_FILE_NAME))).toBe(true);
		const file = await resolveOwnedFile("dl-recent", "profile-2");
		expect(await file.blob.text()).toBe(SHARED_BYTES);
	});
});

describe("DownloadsService library policy", () => {
	test("refuses a download whose source path opts out, without leaking the media file id", async () => {
		await seedLibraryPath("/media", { path: "disabled" });

		let thrown: unknown;
		try {
			await downloadsService.prepare("profile-1", "file-1");
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toMatchObject({ code: "downloads.disabled", category: "forbidden" });
		expect(JSON.stringify(thrown)).not.toContain("file-1");
		expect(await downloadsRepository.findByProfile("profile-1")).toEqual([]);
	});

	test("refuses a download whose library opts out while its path inherits", async () => {
		await seedLibraryPath("/media", { library: "disabled" });

		await expect(downloadsService.prepare("profile-1", "file-1")).rejects.toMatchObject({ code: "downloads.disabled" });
		expect(await downloadsRepository.findByProfile("profile-1")).toEqual([]);
	});

	test("queues a download when the path opts in, but the server kill-switch still wins", async () => {
		await seedLibraryPath("/media", { path: "enabled" });

		const view = await downloadsService.prepare("profile-1", "file-1");
		expect(view.status).toBe("pending");

		systemSettingsStore.setRuntimeValue("downloads.enabled", false);
		await expect(downloadsService.prepare("profile-1", "file-2")).rejects.toMatchObject({ code: "downloads.disabled" });
	});

	test("refuses a smart plan whose episode paths opt out", async () => {
		await seedSeason();
		await seedLibraryPath("/tv", { path: "disabled" });

		await expect(downloadsService.smartDownloadPlan("profile-1", { metadataId: "show-1" })).rejects.toMatchObject({
			code: "downloads.disabled",
			category: "forbidden",
		});
		expect(await downloadsRepository.findByProfile("profile-1")).toEqual([]);
	});
});

describe("DownloadsService job ownership", () => {
	test("shows a job to its owner only, with a download link once it is completed", async () => {
		await insertDownload({ id: "dl-1" });
		expect(await downloadsService.getJobViewForProfile("dl-1", "profile-2")).toBeNull();
		expect(await downloadsService.getJobViewForProfile("dl-1", "profile-1")).toMatchObject({ downloadUrl: null });

		await insertDownload({ id: "dl-2", status: "completed", sizeBytes: 5, fileName: "movie.mp4" });
		expect(await downloadsService.getJobViewForProfile("dl-2", "profile-1")).toMatchObject({
			downloadUrl: "/v1/me/downloads/dl-2/file",
		});
	});

	test("refuses to cancel or delete another profile's job and keeps the row", async () => {
		await insertDownload({ id: "dl-1" });

		await expect(downloadsService.cancelForProfile("dl-1", "profile-2")).rejects.toMatchObject({
			code: "download_not_found",
			category: "not_found",
		});
		await expect(downloadsService.deleteForProfile("dl-1", "profile-2")).rejects.toMatchObject({
			code: "download_not_found",
			category: "not_found",
		});
		expect(await downloadsRepository.findById("dl-1")).toMatchObject({ id: "dl-1", status: "pending" });
	});

	test("refuses to cancel a completed download", async () => {
		await insertDownload({ id: "dl-1", status: "completed", sizeBytes: 5, fileName: "movie.mp4" });

		await expect(downloadsService.cancelForProfile("dl-1", "profile-1")).rejects.toMatchObject({
			code: "completed_download_cancel",
			category: "conflict",
		});
	});
});

describe("DownloadsService.ownedDownloadForProfile", () => {
	test("returns the owned row to the profile that owns the job", async () => {
		await insertDownload({ id: "dl-1", status: "failed", quality: "1080p-high" });

		const row = await downloadsService.ownedDownloadForProfile("dl-1", "profile-1");

		expect(row.id).toBe("dl-1");
		expect(row.profileId).toBe("profile-1");
		expect(row.mediaFileId).toBe("file-1");
		expect(row.quality).toBe("1080p-high");
		expect(row.status).toBe("failed");
	});

	test("answers download_not_found to another profile instead of the row", async () => {
		await insertDownload({ id: "dl-1", status: "failed" });

		await expect(downloadsService.ownedDownloadForProfile("dl-1", "profile-2")).rejects.toMatchObject({
			category: "not_found",
			code: "download_not_found",
		});
	});

	test("answers download_not_found for a missing job", async () => {
		await expect(downloadsService.ownedDownloadForProfile("dl-missing", "profile-1")).rejects.toMatchObject({
			category: "not_found",
			code: "download_not_found",
		});
	});
});

describe("DownloadsService.resolveFileForRow", () => {
	test("returns the finished file to the profile that owns the job", async () => {
		await insertDownload({ id: "dl-1", status: "completed", sizeBytes: 5, fileName: "movie.mp4" });
		mkdirSync(join(serverConfig.paths.downloads, "dl-1"), { recursive: true });
		writeFileSync(artifactPath("dl-1", "movie.mp4"), "bytes");

		const result = await resolveOwnedFile("dl-1", "profile-1");

		expect(result.fileName).toBe("movie.mp4");
		expect(await result.blob.text()).toBe("bytes");
	});

	test("answers download_not_found to another profile instead of the file", async () => {
		await insertDownload({ id: "dl-1", status: "completed", sizeBytes: 5, fileName: "movie.mp4" });
		mkdirSync(join(serverConfig.paths.downloads, "dl-1"), { recursive: true });
		writeFileSync(artifactPath("dl-1", "movie.mp4"), "bytes");

		await expect(resolveOwnedFile("dl-1", "profile-2")).rejects.toMatchObject({
			category: "not_found",
			code: "download_not_found",
		});
	});

	test("answers download_not_found when the finished file is gone from disk", async () => {
		await insertDownload({ id: "dl-1", status: "completed", sizeBytes: 5, fileName: "movie.mp4" });

		await expect(resolveOwnedFile("dl-1", "profile-1")).rejects.toMatchObject({
			category: "not_found",
			code: "download_not_found",
		});
	});
});

describe("DownloadsService.deleteAllForProfiles", () => {
	test("removes a deleted profile's download rows and artifacts eagerly and keeps another profile's row", async () => {
		await insertDownload({ id: "dl-gone", status: "completed", sizeBytes: 11, fileName: "My.Movie.720p-mobile.mp4" });
		await insertDownload({
			id: "dl-other",
			profileId: "profile-2",
			mediaFileId: "file-2",
			status: "completed",
			sizeBytes: 11,
			fileName: "Other.720p-mobile.mp4",
		});
		const artifactPath = processedArtifactPath("My.Movie.720p-mobile.mp4");
		mkdirSync(dirname(artifactPath), { recursive: true });
		writeFileSync(artifactPath, "video-bytes");

		await downloadsService.deleteAllForProfiles(["profile-1"]);

		expect(await downloadsRepository.findById("dl-gone")).toBeUndefined();
		expect(await downloadsRepository.findById("dl-other")).toBeDefined();
		expect(await fileExists(artifactPath)).toBe(false);
	});
});

describe("DownloadsService.process", () => {
	test("runs a pending download to completed and records the artifact size", async () => {
		await insertDownload({ id: "dl-1" });
		fakeFfmpeg(0, (outputPath) => writeFileSync(outputPath, "video-bytes"));

		await downloadsService.process("dl-1");

		expect(await downloadsRepository.findById("dl-1")).toMatchObject({
			status: "completed",
			progressPercent: 100,
			sizeBytes: 11,
			fileName: "My.Movie.720p-mobile.mp4",
		});
		expect(await fileExists(processedArtifactPath("My.Movie.720p-mobile.mp4"))).toBe(true);
	});

	test("sanitizes characters that are illegal in file names", async () => {
		await insertDownload({ id: "dl-bad", mediaFileId: "file-bad" });
		fakeFfmpeg(0, (outputPath) => writeFileSync(outputPath, "x"));

		await downloadsService.process("dl-bad");

		expect(await downloadsRepository.findById("dl-bad")).toMatchObject({ fileName: "Bad_Name_.720p-mobile.mp4" });
	});

	test("a failed ffmpeg run marks the job failed and removes the partial file", async () => {
		await insertDownload({ id: "dl-1" });
		fakeFfmpeg(1, (outputPath) => writeFileSync(outputPath, "partial"));

		await downloadsService.process("dl-1");

		expect(await downloadsRepository.findById("dl-1")).toMatchObject({ status: "failed", errorText: "download.ffmpeg_failed" });
		expect(await fileExists(processedArtifactPath("My.Movie.720p-mobile.mp4"))).toBe(false);
	});

	test("an empty artifact fails the job", async () => {
		await insertDownload({ id: "dl-1" });
		fakeFfmpeg(0, (outputPath) => writeFileSync(outputPath, ""));

		await downloadsService.process("dl-1");

		expect(await downloadsRepository.findById("dl-1")).toMatchObject({ status: "failed", errorText: "download.empty_output" });
	});

	test("a cancellation during the run keeps the job cancelled and drops the artifact", async () => {
		await insertDownload({ id: "dl-1" });
		fakeFfmpeg(0, async (outputPath) => {
			writeFileSync(outputPath, "partial");
			await downloadsRepository.update("dl-1", { status: "cancelled" });
		});

		await downloadsService.process("dl-1");

		expect(await downloadsRepository.findById("dl-1")).toMatchObject({ status: "cancelled" });
		expect(await fileExists(processedArtifactPath("My.Movie.720p-mobile.mp4"))).toBe(false);
	});

	test("an artifact that would exceed the storage quota fails the job with a storage limit", async () => {
		await insertDownload({ id: "dl-done", status: "completed", sizeBytes: 95, fileName: "done.mp4" });
		await insertDownload({ id: "dl-1" });
		systemSettingsStore.setRuntimeValue("downloads.maxStorageBytesPerProfile", 100);
		fakeFfmpeg(0, (outputPath) => writeFileSync(outputPath, "0123456789"));

		await downloadsService.process("dl-1");

		expect(await downloadsRepository.findById("dl-1")).toMatchObject({ status: "failed", errorText: "download.storage_limit" });
	});

	test("a download the downloads disk cannot hold fails with a storage limit before transcoding", async () => {
		await seedHugeFile();
		await insertDownload({ id: "dl-huge", mediaFileId: "file-huge" });
		fakeFfmpeg(0, (outputPath) => writeFileSync(outputPath, "video-bytes"));

		await downloadsService.process("dl-huge");

		expect(await downloadsRepository.findById("dl-huge")).toMatchObject({ status: "failed", errorText: "download.storage_limit" });
		expect(await fileExists(join(serverConfig.paths.downloads, "by-path"))).toBe(false);
	});

	test("a job whose media file has no path fails instead of staying pending", async () => {
		await insertDownload({ id: "dl-1", mediaFileId: "file-no-path" });

		await downloadsService.process("dl-1");

		expect(await downloadsRepository.findById("dl-1")).toMatchObject({ status: "failed", errorText: "download.media_missing" });
	});

	test("a job that is no longer pending is left untouched", async () => {
		await insertDownload({ id: "dl-1", status: "completed", sizeBytes: 5, fileName: "kept.mp4" });

		await downloadsService.process("dl-1");

		expect(await downloadsRepository.findById("dl-1")).toMatchObject({ status: "completed", sizeBytes: 5, fileName: "kept.mp4" });
	});

	test("a run whose ffmpeg fails to start hands its slot back, so the worker's retry runs it", async () => {
		await insertDownload({ id: "dl-1" });
		const spawnFailure = new Error("spawn failed");
		spies.push(
			spyOn(ffMpegService, "create").mockImplementationOnce(() => {
				throw spawnFailure;
			}),
		);

		await expect(downloadsService.process("dl-1")).rejects.toBe(spawnFailure);
		expect(await downloadsRepository.findById("dl-1")).toMatchObject({ status: "pending" });

		fakeFfmpeg(0, (outputPath) => writeFileSync(outputPath, "video-bytes"));
		await downloadsService.process("dl-1");

		expect(await downloadsRepository.findById("dl-1")).toMatchObject({ status: "completed", sizeBytes: 11 });
	});
});

describe("DownloadsService.process access recheck", () => {
	test("cancels a queued download without transcoding when the profile's downloads are blocked after queueing", async () => {
		systemSettingsStore.setRuntimeValue("downloads.maxStorageBytesPerProfile", 1_500);
		const downloadId = (await downloadsService.prepare("profile-1", "file-1")).id;
		await insertProfilePolicies(db.client(), { id: "policy-blocked", name: "No downloads", rules: { "downloads.block": true } });
		await db.client().update(schema.profiles).set({ policyId: "policy-blocked" }).where(eq(schema.profiles.id, "profile-1"));
		profilesRepository.invalidateCached("profile-1");
		const partialName = `My.Movie.720p-mobile.mp4.${downloadId}.part.mp4`;
		mkdirSync(join(serverConfig.paths.downloads, "by-path", MOVIE_PATH_KEY.slice(0, 2), MOVIE_PATH_KEY, "720p-mobile"), {
			recursive: true,
		});
		writeFileSync(processedArtifactPath(partialName), "stale-partial");
		let starts = 0;
		fakeFfmpeg(0, (outputPath) => {
			starts++;
			writeFileSync(outputPath, "video-bytes");
		});

		await downloadsService.process(downloadId);

		expect(starts).toBe(0);
		expect(await downloadsRepository.findById(downloadId)).toMatchObject({ status: "cancelled", errorText: "profile.downloads_blocked" });
		expect(await fileExists(processedArtifactPath(partialName))).toBe(false);
		expect(await fileExists(processedArtifactPath("My.Movie.720p-mobile.mp4"))).toBe(false);
		expect((await downloadsService.list("profile-1")).quota).toEqual({ maxBytes: 1_500, usedBytes: 0 });
	});

	test("cancels a queued download without transcoding when the library disables downloads after queueing", async () => {
		const downloadId = (await downloadsService.prepare("profile-1", "file-1")).id;
		await seedLibraryPath("/media", { path: "disabled" });
		let starts = 0;
		fakeFfmpeg(0, (outputPath) => {
			starts++;
			writeFileSync(outputPath, "video-bytes");
		});

		await downloadsService.process(downloadId);

		expect(starts).toBe(0);
		expect(await downloadsRepository.findById(downloadId)).toMatchObject({ status: "cancelled", errorText: "downloads.disabled" });
		expect(await fileExists(processedArtifactPath("My.Movie.720p-mobile.mp4"))).toBe(false);
	});

	test("cancels a queued download without transcoding when the rating ceiling drops below the title after queueing", async () => {
		const downloadId = (await downloadsService.prepare("profile-1", "file-1")).id;
		await db.client().update(schema.metadata).set({ contentRating: "R" }).where(eq(schema.metadata.id, "meta-1"));
		await insertProfilePolicies(db.client(), {
			id: "policy-kids",
			name: "Kids",
			rules: { "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "content.includeUnrated": false },
		});
		await db.client().update(schema.profiles).set({ policyId: "policy-kids" }).where(eq(schema.profiles.id, "profile-1"));
		profilesRepository.invalidateCached("profile-1");
		let starts = 0;
		fakeFfmpeg(0, (outputPath) => {
			starts++;
			writeFileSync(outputPath, "video-bytes");
		});

		await downloadsService.process(downloadId);

		expect(starts).toBe(0);
		expect(await downloadsRepository.findById(downloadId)).toMatchObject({ status: "cancelled", errorText: "download.rating_blocked" });
		expect(await fileExists(processedArtifactPath("My.Movie.720p-mobile.mp4"))).toBe(false);
	});
});

describe("DownloadsService.process access recheck after later revocations", () => {
	test("cancels a queued download without transcoding when downloads are disabled on the server after queueing", async () => {
		const downloadId = (await downloadsService.prepare("profile-1", "file-1")).id;
		systemSettingsStore.setRuntimeValue("downloads.enabled", false);
		let starts = 0;
		fakeFfmpeg(0, (outputPath) => {
			starts++;
			writeFileSync(outputPath, "video-bytes");
		});

		await downloadsService.process(downloadId);

		expect(starts).toBe(0);
		expect(await downloadsRepository.findById(downloadId)).toMatchObject({ status: "cancelled", errorText: "downloads.disabled" });
		expect(await fileExists(processedArtifactPath("My.Movie.720p-mobile.mp4"))).toBe(false);
	});

	test("cancels a queued download without transcoding when a plugin denies downloads after queueing", async () => {
		const downloadId = (await downloadsService.prepare("profile-1", "file-1")).id;
		const unsubscribe = pluginAccessBus.register("downloads-guard-plugin", {
			id: "downloads-guard",
			beforeAccess: (context) =>
				context.resource === "download" && context.action === "download"
					? { allowed: false, code: "download.unavailable", message: "Downloads are denied by a plugin" }
					: undefined,
		});
		let starts = 0;
		fakeFfmpeg(0, (outputPath) => {
			starts++;
			writeFileSync(outputPath, "video-bytes");
		});

		try {
			await downloadsService.process(downloadId);
		} finally {
			unsubscribe();
		}

		expect(starts).toBe(0);
		expect(await downloadsRepository.findById(downloadId)).toMatchObject({ status: "cancelled", errorText: "download.unavailable" });
		expect(await fileExists(processedArtifactPath("My.Movie.720p-mobile.mp4"))).toBe(false);
	});

	test("completes a queued download that still passes every access check", async () => {
		const downloadId = (await downloadsService.prepare("profile-1", "file-1")).id;
		let starts = 0;
		fakeFfmpeg(0, (outputPath) => {
			starts++;
			writeFileSync(outputPath, "video-bytes");
		});

		await downloadsService.process(downloadId);

		expect(starts).toBe(1);
		expect(await downloadsRepository.findById(downloadId)).toMatchObject({
			status: "completed",
			progressPercent: 100,
			sizeBytes: 11,
			fileName: "My.Movie.720p-mobile.mp4",
		});
		expect(await fileExists(processedArtifactPath("My.Movie.720p-mobile.mp4"))).toBe(true);
	});
});

describe("DownloadsService crashed-download leftovers", () => {
	const FINAL_NAME = "My.Movie.720p-mobile.mp4";
	const PARTIAL_NAME = "My.Movie.720p-mobile.mp4.dl-1.part.mp4";

	function plantLeftover(fileName: string, bytes: string): void {
		mkdirSync(join(serverConfig.paths.downloads, "by-path", MOVIE_PATH_KEY.slice(0, 2), MOVIE_PATH_KEY, "720p-mobile"), {
			recursive: true,
		});
		writeFileSync(processedArtifactPath(fileName), bytes);
	}

	test("completes a download whose stale partial sits at the final path and leaves no partial behind", async () => {
		await insertDownload({ id: "dl-1", sizeBytes: 1_000 });
		plantLeftover(FINAL_NAME, "stale-partial");
		fakeFfmpeg(0, (outputPath) => writeFileSync(outputPath, "video-bytes"));

		await downloadsService.process("dl-1");

		expect(await downloadsRepository.findById("dl-1")).toMatchObject({
			status: "completed",
			sizeBytes: 11,
			fileName: "My.Movie.720p-mobile.mp4",
		});
		const file = await resolveOwnedFile("dl-1", "profile-1");
		expect(await file.blob.text()).toBe("video-bytes");
		expect(await fileExists(processedArtifactPath(PARTIAL_NAME))).toBe(false);
	});

	test("removes the partial file of a failed download and releases its quota reservation", async () => {
		systemSettingsStore.setRuntimeValue("downloads.maxStorageBytesPerProfile", 1_500);
		await insertDownload({ id: "dl-1", sizeBytes: 1_000 });
		fakeFfmpeg(1, (outputPath) => writeFileSync(outputPath, "partial"));

		await downloadsService.process("dl-1");

		expect(await downloadsRepository.findById("dl-1")).toMatchObject({ status: "failed", errorText: "download.ffmpeg_failed" });
		expect(await fileExists(processedArtifactPath(PARTIAL_NAME))).toBe(false);
		expect(await fileExists(processedArtifactPath(FINAL_NAME))).toBe(false);
		expect((await downloadsService.list("profile-1")).quota).toEqual({ maxBytes: 1_500, usedBytes: 0 });
	});

	test("removes the leftover files of a download marked failed and releases its reservation", async () => {
		systemSettingsStore.setRuntimeValue("downloads.maxStorageBytesPerProfile", 1_500);
		await insertDownload({ id: "dl-1", status: "processing", sizeBytes: 1_000, fileName: FINAL_NAME });
		plantLeftover(FINAL_NAME, "stale-final");
		plantLeftover(PARTIAL_NAME, "stale-partial");

		await downloadsService.markFailed("dl-1", "download.ffmpeg_failed");

		expect(await downloadsRepository.findById("dl-1")).toMatchObject({ status: "failed", errorText: "download.ffmpeg_failed" });
		expect(await fileExists(processedArtifactPath(FINAL_NAME))).toBe(false);
		expect(await fileExists(processedArtifactPath(PARTIAL_NAME))).toBe(false);
		expect((await downloadsService.list("profile-1")).quota).toEqual({ maxBytes: 1_500, usedBytes: 0 });
	});

	test("reconciliation removes a crashed download's leftovers before requeueing it with its reservation kept", async () => {
		systemSettingsStore.setRuntimeValue("downloads.maxStorageBytesPerProfile", 1_500);
		await insertDownload({ id: "dl-1", status: "processing", sizeBytes: 1_000, fileName: FINAL_NAME });
		plantLeftover(FINAL_NAME, "stale-final");
		plantLeftover(PARTIAL_NAME, "stale-partial");

		expect(await downloadsService.reconcileOnStartup()).toBe(1);

		expect(await downloadsRepository.findById("dl-1")).toMatchObject({ status: "pending" });
		expect(await fileExists(processedArtifactPath(FINAL_NAME))).toBe(false);
		expect(await fileExists(processedArtifactPath(PARTIAL_NAME))).toBe(false);
		expect((await downloadsService.list("profile-1")).quota).toEqual({ maxBytes: 1_500, usedBytes: 1_000 });
	});
});

describe("DownloadsService completed-download notification", () => {
	test("stores a notification for the profile owner", async () => {
		await insertDownload({ id: "dl-1" });
		fakeFfmpeg(0, (outputPath) => writeFileSync(outputPath, "video-bytes"));

		await downloadsService.process("dl-1");

		expect(await selectNotifications(db.client())).toEqual([
			expect.objectContaining({
				userId: "user-1",
				profileId: "profile-1",
				type: "download_completed",
				title: "notification.download_completed",
				link: "/downloads",
				data: { downloadId: "dl-1", mediaFileId: "file-1", fileName: "My.Movie.720p-mobile.mp4" },
			}),
		]);
	});
});

describe("DownloadsService cancellation during output preparation", () => {
	test("stops before ffmpeg starts when a cancellation arrives while the output is prepared", async () => {
		await insertDownload({ id: "dl-1", status: "processing" });
		const row = await downloadsRepository.findById("dl-1");
		if (!row) throw new Error("Expected the download row");

		const context: DownloadRunContext = { logger: downloadsService.logger, abortHandles: new Map() };
		let starts = 0;
		spies.push(
			spyOn(ffMpegService, "create").mockImplementation(() => {
				starts++;

				throw new Error("ffmpeg must not start");
			}),
		);

		const run = runClaimedDownload(
			context,
			{
				row,
				sourcePath: "/media/movie.mkv",
				filePath: "/media/movie.mkv",
				durationSeconds: 3_600,
				sourceFileName: "My.Movie.mkv",
				sourceSizeBytes: 1_000,
			},
			{},
		);
		expect(context.abortHandles.has("dl-1")).toBe(true);
		context.abortHandles.get("dl-1")?.();
		await downloadsRepository.update("dl-1", { status: "cancelled" });
		await run;

		expect(starts).toBe(0);
		expect(await downloadsRepository.findById("dl-1")).toMatchObject({ status: "cancelled" });
	});
});

describe("DownloadsService abort during a run", () => {
	test("reports an abort before ffmpeg starts with the downloads.aborted code", async () => {
		await insertDownload({ id: "dl-abort-prestart", status: "processing" });
		const row = await downloadsRepository.findById("dl-abort-prestart");
		if (!row) throw new Error("Expected the download row");

		const context: DownloadRunContext = { logger: downloadsService.logger, abortHandles: new Map() };
		const controller = new AbortController();
		controller.abort();

		await expect(
			runClaimedDownload(
				context,
				{
					row,
					sourcePath: "/media/movie.mkv",
					filePath: "/media/movie.mkv",
					durationSeconds: 3_600,
					sourceFileName: "My.Movie.mkv",
					sourceSizeBytes: 1_000,
				},
				{ signal: controller.signal },
			),
		).rejects.toMatchObject({ category: "conflict", code: "downloads.aborted" });
	});

	test("leaves an interrupted download pending so the requeued job can resume it", async () => {
		await insertDownload({ id: "dl-abort", status: "processing" });
		const row = await downloadsRepository.findById("dl-abort");
		if (!row) throw new Error("Expected the download row");

		let releaseExit!: () => void;
		const exitGate = new Promise<void>((resolve) => {
			releaseExit = resolve;
		});
		let started = false;
		fakeFfmpeg(1, async () => {
			started = true;
			await exitGate;
		});

		const context: DownloadRunContext = { logger: downloadsService.logger, abortHandles: new Map() };
		const controller = new AbortController();
		const run = runClaimedDownload(
			context,
			{
				row,
				sourcePath: "/media/movie.mkv",
				filePath: "/media/movie.mkv",
				durationSeconds: 3_600,
				sourceFileName: "My.Movie.mkv",
				sourceSizeBytes: 1_000,
			},
			{ signal: controller.signal },
		);

		await waitFor(() => started);
		controller.abort();
		releaseExit();
		await run;

		expect(await downloadsRepository.findById("dl-abort")).toMatchObject({ status: "pending" });
	});
});

describe("DownloadsService overlapping runs of one download", () => {
	test("a finished run keeps the newer run's kill switch and leaves its processing row alone", async () => {
		await insertDownload({ id: "dl-overlap", status: "processing" });
		const row = await downloadsRepository.findById("dl-overlap");
		if (!row) throw new Error("Expected the download row");

		const pending = {
			row,
			sourcePath: "/media/movie.mkv",
			filePath: "/media/movie.mkv",
			durationSeconds: 3_600,
			sourceFileName: "My.Movie.mkv",
			sourceSizeBytes: 1_000,
		};
		const context: DownloadRunContext = { logger: downloadsService.logger, abortHandles: new Map() };

		let releaseExit!: () => void;
		const exitGate = new Promise<void>((resolve) => {
			releaseExit = resolve;
		});
		let secondRunStarted = false;
		fakeFfmpeg(1, async () => {
			secondRunStarted = true;
			await exitGate;
		});

		// The pool force-released the first handler and the requeued job starts a
		// second run of the same row while the first one is still settling.
		const firstRun = runClaimedDownload(context, pending, {});
		context.abortHandles.get("dl-overlap")?.();
		const secondRun = runClaimedDownload(context, pending, {});
		await firstRun;
		await waitFor(() => secondRunStarted);

		expect((await downloadsRepository.findById("dl-overlap"))?.status).toBe("processing");

		// The kill switch the map holds must stop the second run, not the first.
		context.abortHandles.get("dl-overlap")?.();
		releaseExit();
		await secondRun;

		expect((await downloadsRepository.findById("dl-overlap"))?.status).toBe("pending");
	});
});

describe("DownloadsService concurrent thread budget", () => {
	test("two downloads running at once split the ffmpeg thread budget between them", async () => {
		capturedOutputArgs.splice(0);
		capturedInputArgs.splice(0);
		spies.push(spyOn(systemResourcesService, "getFfmpegThreads").mockReturnValue(8));
		await insertDownload({ id: "dl-threads-a", status: "processing" });
		await insertDownload({ id: "dl-threads-b", status: "processing", mediaFileId: "file-3" });
		const first = await downloadsRepository.findById("dl-threads-a");
		const second = await downloadsRepository.findById("dl-threads-b");
		if (!(first && second)) throw new Error("Expected the download rows");

		let releaseExit!: () => void;
		const exitGate = new Promise<void>((resolve) => {
			releaseExit = resolve;
		});
		let started = 0;
		fakeFfmpeg(0, async (outputPath) => {
			started++;
			writeFileSync(outputPath, "video-bytes");
			await exitGate;
		});

		const context: DownloadRunContext = { logger: downloadsService.logger, abortHandles: new Map() };
		const firstRun = runClaimedDownload(
			context,
			{
				row: first,
				sourcePath: "/media/movie.mkv",
				filePath: "/media/movie.mkv",
				durationSeconds: 3_600,
				sourceFileName: "My.Movie.mkv",
				sourceSizeBytes: 1_000,
			},
			{},
		);
		const secondRun = runClaimedDownload(
			context,
			{
				row: second,
				sourcePath: "/media/third.mkv",
				filePath: "/media/third.mkv",
				durationSeconds: 3_600,
				sourceFileName: "Third.mkv",
				sourceSizeBytes: 1_000,
			},
			{},
		);
		await waitFor(() => started === 2);
		releaseExit();
		await Promise.all([firstRun, secondRun]);

		expect(capturedOutputArgs.map((args) => args[args.indexOf("-threads") + 1])).toEqual(["4", "4"]);
		// The decoder cap is an input option; the encoder budget alone would leave it automatic.
		expect(capturedInputArgs.map((args) => args[args.indexOf("-threads") + 1])).toEqual(["4", "4"]);
	});
});

describe("DownloadsService.queueSeason", () => {
	beforeEach(seedSeason);

	test("refuses a season larger than the free space until it is forced, then queues each episode", async () => {
		systemSettingsStore.setRuntimeValue("downloads.maxStorageBytesPerProfile", 500);

		await expect(downloadsService.queueSeason("profile-1", { seasonId: "season-1" }, allowAccess)).rejects.toMatchObject({
			code: "downloads.season_exceeds_quota",
			params: { estimatedBytes: 600, freeBytes: 500 },
		});

		const { results } = await downloadsService.queueSeason("profile-1", { seasonId: "season-1", force: true }, allowAccess);

		expect(results).toHaveLength(2);
		expect(results).toEqual(
			expect.arrayContaining([
				{ id: "ep-1", status: "ok" },
				{ id: "ep-2", status: "error", code: "downloads.no_media_file" },
			]),
		);
		expect((await downloadsRepository.findByProfile("profile-1")).map((row) => row.mediaFileId)).toEqual(["ep-file-1"]);
	});

	test("starts only the oldest queued episode in the single running slot after the season queue", async () => {
		await seedExtraSeasonEpisode();
		systemSettingsStore.setRuntimeValue("downloads.maxConcurrentPerProfile", 1);

		const { results } = await downloadsService.queueSeason("profile-1", { seasonId: "season-1" }, allowAccess);

		expect(results).toEqual(
			expect.arrayContaining([
				{ id: "ep-1", status: "ok" },
				{ id: "ep-4", status: "ok" },
			]),
		);
		const rows = await downloadsRepository.findByProfile("profile-1");
		expect(rows.map((row) => row.mediaFileId).toSorted()).toEqual(["ep-file-1", "ep-file-4"]);
		expect(rows.every((row) => row.status === "pending")).toBe(true);
		const [oldest] = await downloadsRepository.findPendingByProfile("profile-1", 1);
		const started: string[] = [];
		for (const row of rows) {
			if (await workerService.findActiveItem(downloadsProcessWorker.id, row.id)) started.push(row.id);
		}
		expect(started).toHaveLength(1);
		expect(started[0]).toBe(oldest?.id);
	});

	test("starts an episode queued before a later episode is refused access", async () => {
		await seedExtraSeasonEpisode();
		const denyEpisode = (mediaFileId: string) =>
			mediaFileId === "ep-file-4"
				? Promise.reject(new DomainError("forbidden", "No access to this file", { code: "profile.downloads_blocked" }))
				: Promise.resolve();

		const { results } = await downloadsService.queueSeason("profile-1", { seasonId: "season-1" }, denyEpisode);

		expect(results).toEqual(
			expect.arrayContaining([
				{ id: "ep-1", status: "ok" },
				{ id: "ep-4", status: "error", code: "profile.downloads_blocked" },
			]),
		);
		const rows = await downloadsRepository.findByProfile("profile-1");
		expect(rows.map((row) => row.mediaFileId)).toEqual(["ep-file-1"]);
		expect(rows[0]).toMatchObject({ status: "pending" });
		expect(await workerService.findActiveItem(downloadsProcessWorker.id, rows[0]?.id ?? "")).toMatchObject({ id: expect.any(String) });
	});

	test("reports an episode whose file the profile may not stream by its code and queues nothing for it", async () => {
		const denyAccess = () => Promise.reject(new DomainError("forbidden", "No access to this file", { code: "profile.downloads_blocked" }));

		const { results } = await downloadsService.queueSeason("profile-1", { seasonId: "season-1" }, denyAccess);

		expect(results).toEqual(expect.arrayContaining([{ id: "ep-1", status: "error", code: "profile.downloads_blocked" }]));
		expect(await downloadsRepository.findByProfile("profile-1")).toEqual([]);
	});
});

describe("DownloadsService.queueSeason outcomes", () => {
	beforeEach(seedSeason);

	test("queues every episode with a file and reports the file-less one in episode order", async () => {
		await seedExtraSeasonEpisode();

		const { results } = await downloadsService.queueSeason("profile-1", { seasonId: "season-1" }, allowAccess);

		expect(results).toEqual([
			{ id: "ep-1", status: "ok" },
			{ id: "ep-2", status: "error", code: "downloads.no_media_file" },
			{ id: "ep-4", status: "ok" },
		]);
		expect((await downloadsRepository.findByProfile("profile-1")).map((row) => row.mediaFileId).toSorted()).toEqual([
			"ep-file-1",
			"ep-file-4",
		]);
	});

	test("flags only the episode in a downloads-disabled library path and queues the rest", async () => {
		await seedExtraSeasonEpisode();
		await db.client().update(schema.mediaFiles).set({ filePath: "/tv-blocked/e4.mkv" }).where(eq(schema.mediaFiles.id, "ep-file-4"));
		await seedLibraryPath("/tv", { path: "enabled" });
		await seedLibraryPath("/tv-blocked", { path: "disabled" });

		const { results } = await downloadsService.queueSeason("profile-1", { seasonId: "season-1" }, allowAccess);

		expect(results).toEqual([
			{ id: "ep-1", status: "ok" },
			{ id: "ep-2", status: "error", code: "downloads.no_media_file" },
			{ id: "ep-4", status: "error", code: "downloads.disabled" },
		]);
		expect((await downloadsRepository.findByProfile("profile-1")).map((row) => row.mediaFileId)).toEqual(["ep-file-1"]);
	});

	test("reports an episode whose file vanished during its access check as not found", async () => {
		await seedExtraSeasonEpisode();
		const vanishFile = async (mediaFileId: string) => {
			if (mediaFileId === "ep-file-4") await db.client().delete(schema.mediaFiles).where(eq(schema.mediaFiles.id, "ep-file-4"));
		};

		const { results } = await downloadsService.queueSeason("profile-1", { seasonId: "season-1" }, vanishFile);

		expect(results).toEqual([
			{ id: "ep-1", status: "ok" },
			{ id: "ep-2", status: "error", code: "downloads.no_media_file" },
			{ id: "ep-4", status: "error", code: "entity.not_found" },
		]);
		expect((await downloadsRepository.findByProfile("profile-1")).map((row) => row.mediaFileId)).toEqual(["ep-file-1"]);
	});

	test("reports the episode the queue hook rejects by its code and queues the rest", async () => {
		await seedExtraSeasonEpisode();
		const unsubscribe = pluginHookBus.register("season-test-plugin", "beforeDownloadQueue", (input) =>
			input.candidate.mediaFileId === "ep-file-4" ? rejectPluginHook("held by policy") : undefined,
		);

		try {
			const { results } = await downloadsService.queueSeason("profile-1", { seasonId: "season-1" }, allowAccess);

			expect(results).toEqual([
				{ id: "ep-1", status: "ok" },
				{ id: "ep-2", status: "error", code: "downloads.no_media_file" },
				{ id: "ep-4", status: "error", code: "plugin.hook_rejected" },
			]);
			expect((await downloadsRepository.findByProfile("profile-1")).map((row) => row.mediaFileId)).toEqual(["ep-file-1"]);
		} finally {
			unsubscribe();
		}
	});

	test("queues nothing for a season without episodes", async () => {
		await db.client().insert(schema.seasons).values({ id: "season-empty", stableKey: "show-1-s9", metadataId: "show-1", seasonNumber: 9 });

		const { results } = await downloadsService.queueSeason("profile-1", { seasonId: "season-empty" }, allowAccess);

		expect(results).toEqual([]);
		expect(await downloadsRepository.findByProfile("profile-1")).toEqual([]);
	});
});

describe("Download source confinement", () => {
	test("fails a download whose stored source path escapes its active library, without starting ffmpeg", async () => {
		const root = mkdtempSync(join(tmpdir(), "rv-download-source-"));
		const outside = mkdtempSync(join(tmpdir(), "rv-download-outside-"));
		try {
			writeFileSync(join(outside, "movie.mkv"), "video");
			symlinkSync(join(outside, "movie.mkv"), join(root, "movie.mkv"));
			await db.client().insert(schema.libraryPaths).values({
				id: "path-download-escape",
				libraryId: "lib-1",
				stableKey: "path-download-escape",
				path: root,
			});
			await db
				.client()
				.insert(schema.mediaFiles)
				.values({
					id: "file-escape",
					libraryId: "lib-1",
					metadataId: "meta-1",
					movieId: "movie-1",
					fileName: "movie.mkv",
					filePath: join(root, "movie.mkv"),
					size: 5,
					duration: 3_600,
				});
			await insertDownload({ id: "dl-escape", mediaFileId: "file-escape", status: "pending" });
			let starts = 0;
			spies.push(
				spyOn(ffMpegService, "create").mockImplementation(() => {
					starts++;

					throw new Error("ffmpeg must not start");
				}),
			);

			await downloadsService.process("dl-escape");

			expect(starts).toBe(0);
			expect(await downloadsRepository.findById("dl-escape")).toMatchObject({ status: "failed", errorText: "download.media_missing" });
		} finally {
			rmSync(root, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	});

	test("resolves a confined source to its real path", async () => {
		const root = mkdtempSync(join(tmpdir(), "rv-download-real-"));
		try {
			writeFileSync(join(root, "movie.mkv"), "video");
			await db.client().insert(schema.libraryPaths).values({
				id: "path-download-real",
				libraryId: "lib-1",
				stableKey: "path-download-real",
				path: root,
			});
			await db
				.client()
				.insert(schema.mediaFiles)
				.values({
					id: "file-real",
					libraryId: "lib-1",
					metadataId: "meta-1",
					movieId: "movie-1",
					fileName: "movie.mkv",
					filePath: join(root, "movie.mkv"),
					size: 5,
					duration: 3_600,
				});
			await insertDownload({ id: "dl-real", mediaFileId: "file-real", status: "pending" });

			const pending = await loadPendingDownload("dl-real");

			expect(pending?.filePath).toBe(join(realpathSync(root), "movie.mkv"));
			expect(pending?.sourcePath).toBe(join(root, "movie.mkv"));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("Download artifact identity under a symlinked library root", () => {
	test("completes, serves and deletes a download whose library root is a symlink", async () => {
		const realRoot = mkdtempSync(join(tmpdir(), "rv-download-symlink-real-"));
		const mountRoot = mkdtempSync(join(tmpdir(), "rv-download-symlink-mount-"));
		const libraryRoot = join(mountRoot, "library");
		try {
			writeFileSync(join(realRoot, "movie.mkv"), "video");
			symlinkSync(realRoot, libraryRoot, "dir");
			const storedPath = join(libraryRoot, "movie.mkv");
			await db
				.client()
				.insert(schema.libraryPaths)
				.values({ id: "path-download-symlinked", libraryId: "lib-1", stableKey: "path-download-symlinked", path: libraryRoot });
			await db.client().insert(schema.mediaFiles).values({
				id: "file-symlinked",
				libraryId: "lib-1",
				metadataId: "meta-1",
				movieId: "movie-1",
				fileName: "movie.mkv",
				filePath: storedPath,
				size: 5,
				duration: 3_600,
			});
			const view = await downloadsService.prepare("profile-1", "file-symlinked");
			fakeFfmpeg(0, (outputPath) => writeFileSync(outputPath, SHARED_BYTES));

			await downloadsService.process(view.id);

			expect(await downloadsRepository.findById(view.id)).toMatchObject({ status: "completed" });
			const artifactPath = join(downloadDirectoryForPath(storedPath, "720p-mobile"), "movie.720p-mobile.mp4");
			expect(await fileExists(artifactPath)).toBe(true);

			const served = await resolveOwnedFile(view.id, "profile-1");
			expect(await served.blob.text()).toBe(SHARED_BYTES);

			await downloadsService.deleteForProfile(view.id, "profile-1");

			expect(await fileExists(artifactPath)).toBe(false);
		} finally {
			rmSync(realRoot, { recursive: true, force: true });
			rmSync(mountRoot, { recursive: true, force: true });
		}
	});

	test("cancels a queued download when its symlinked library path is disabled after queueing", async () => {
		const realRoot = mkdtempSync(join(tmpdir(), "rv-download-policy-real-"));
		const mountRoot = mkdtempSync(join(tmpdir(), "rv-download-policy-mount-"));
		const libraryRoot = join(mountRoot, "library");
		try {
			writeFileSync(join(realRoot, "movie.mkv"), "video");
			symlinkSync(realRoot, libraryRoot, "dir");
			await db.client().insert(schema.libraryPaths).values({
				id: "path-download-policy",
				libraryId: "lib-1",
				stableKey: "path-download-policy",
				path: libraryRoot,
				downloadsPolicy: "enabled",
			});
			await db
				.client()
				.insert(schema.mediaFiles)
				.values({
					id: "file-policy",
					libraryId: "lib-1",
					metadataId: "meta-1",
					movieId: "movie-1",
					fileName: "movie.mkv",
					filePath: join(libraryRoot, "movie.mkv"),
					size: 5,
					duration: 3_600,
				});
			const view = await downloadsService.prepare("profile-1", "file-policy");
			await db
				.client()
				.update(schema.libraryPaths)
				.set({ downloadsPolicy: "disabled" })
				.where(eq(schema.libraryPaths.id, "path-download-policy"));
			let starts = 0;
			spies.push(
				spyOn(ffMpegService, "create").mockImplementation(() => {
					starts++;

					throw new Error("ffmpeg must not start");
				}),
			);

			await downloadsService.process(view.id);

			expect(starts).toBe(0);
			expect(await downloadsRepository.findById(view.id)).toMatchObject({ status: "cancelled", errorText: "downloads.disabled" });
		} finally {
			rmSync(realRoot, { recursive: true, force: true });
			rmSync(mountRoot, { recursive: true, force: true });
		}
	});
});

describe("DownloadsService.reconcileOnStartup", () => {
	test("re-queues interrupted jobs whose media file exists and fails the rest", async () => {
		const failed: Array<{ downloadId: string; profileId: string; mediaFileId: string; reason: string }> = [];
		const unsubscribe = pluginEventBus.on("download-observer", "download.failed", (payload) => {
			failed.push(payload);
		});
		try {
			await insertDownload({ id: "dl-a", status: "processing" });
			await insertDownload({ id: "dl-b", status: "pending", mediaFileId: "file-no-path" });

			expect(await downloadsService.reconcileOnStartup()).toBe(1);
			await waitFor(() => failed.length === 1);
		} finally {
			unsubscribe();
		}

		expect(await downloadsRepository.findById("dl-a")).toMatchObject({ status: "pending" });
		expect(await downloadsRepository.findById("dl-b")).toMatchObject({ status: "failed", errorText: "download.media_missing" });
		expect(await workerService.findActiveItem(downloadsProcessWorker.id, "dl-a")).toMatchObject({ id: expect.any(String) });
		expect(failed).toEqual([
			expect.objectContaining({
				downloadId: "dl-b",
				profileId: "profile-1",
				mediaFileId: "file-no-path",
				reason: "download.media_missing",
			}),
		]);
	});
});

describe("DownloadsService.sweepExpired", () => {
	test("keeps every job while retention is disabled", async () => {
		systemSettingsStore.setRuntimeValue("downloads.retentionDays", 0);
		await insertDownload({ id: "dl-old", status: "completed", sizeBytes: 5, updatedAt: daysAgo(30) });

		expect(await downloadsService.sweepExpired()).toEqual({ removed: 0 });
		expect(await downloadsRepository.findById("dl-old")).toMatchObject({ id: "dl-old" });
	});

	test("removes expired jobs with their artifacts and keeps recent ones", async () => {
		systemSettingsStore.setRuntimeValue("downloads.retentionDays", 14);
		await insertDownload({ id: "dl-old", status: "completed", sizeBytes: 5, fileName: "old.mp4", updatedAt: daysAgo(30) });
		await insertDownload({ id: "dl-new", status: "completed", sizeBytes: 5, fileName: "new.mp4", updatedAt: new Date() });
		for (const [id, fileName] of [
			["dl-old", "old.mp4"],
			["dl-new", "new.mp4"],
		] as const) {
			mkdirSync(join(serverConfig.paths.downloads, id), { recursive: true });
			writeFileSync(artifactPath(id, fileName), "x");
		}

		expect(await downloadsService.sweepExpired()).toEqual({ removed: 1 });

		expect(await downloadsRepository.findById("dl-old")).toBeUndefined();
		expect(await fileExists(artifactPath("dl-old", "old.mp4"))).toBe(false);
		expect(await downloadsRepository.findById("dl-new")).toMatchObject({ id: "dl-new" });
		expect(await fileExists(artifactPath("dl-new", "new.mp4"))).toBe(true);
	});

	test("removes nothing when no job is expired", async () => {
		systemSettingsStore.setRuntimeValue("downloads.retentionDays", 14);
		await insertDownload({ id: "dl-recent", status: "completed", sizeBytes: 5, fileName: "recent.mp4", updatedAt: new Date() });

		expect(await downloadsService.sweepExpired()).toEqual({ removed: 0 });
		expect(await downloadsRepository.findById("dl-recent")).toMatchObject({ id: "dl-recent" });
	});

	test("removes a legacy artifact and keeps a by-path artifact with the same file name", async () => {
		systemSettingsStore.setRuntimeValue("downloads.retentionDays", 14);
		await insertDownload({ id: "dl-legacy", status: "completed", sizeBytes: 5, fileName: "same.mp4", updatedAt: daysAgo(30) });
		const byPathFile = join(downloadDirectoryForPath("/media/movie.mkv", "720p-mobile"), "same.mp4");
		mkdirSync(join(serverConfig.paths.downloads, "dl-legacy"), { recursive: true });
		writeFileSync(artifactPath("dl-legacy", "same.mp4"), "x");
		mkdirSync(join(byPathFile, ".."), { recursive: true });
		writeFileSync(byPathFile, "x");

		expect(await downloadsService.sweepExpired()).toEqual({ removed: 1 });

		expect(await downloadsRepository.findById("dl-legacy")).toBeUndefined();
		expect(await fileExists(artifactPath("dl-legacy", "same.mp4"))).toBe(false);
		expect(await fileExists(byPathFile)).toBe(true);
	});

	test("removes an expired row whose artifact never landed on disk", async () => {
		systemSettingsStore.setRuntimeValue("downloads.retentionDays", 14);
		await insertDownload({
			id: "dl-ghost",
			status: "completed",
			mediaFileId: "file-3",
			sizeBytes: 5,
			fileName: "ghost.mp4",
			updatedAt: daysAgo(30),
		});

		expect(await downloadsService.sweepExpired()).toEqual({ removed: 1 });
		expect(await downloadsRepository.findById("dl-ghost")).toBeUndefined();
	});
});

describe("DownloadsService.sweepExpired shared artifacts", () => {
	test("removes the shared by-path artifact only when its last expired row goes", async () => {
		systemSettingsStore.setRuntimeValue("downloads.retentionDays", 14);
		await insertDownload({ id: "dl-shared-1", status: "completed", sizeBytes: 5, fileName: "shared.mp4", updatedAt: daysAgo(30) });
		await insertDownload({
			id: "dl-shared-2",
			status: "completed",
			profileId: "profile-2",
			sizeBytes: 5,
			fileName: "shared.mp4",
			updatedAt: daysAgo(30),
		});
		const byPathFile = join(downloadDirectoryForPath("/media/movie.mkv", "720p-mobile"), "shared.mp4");
		const partialFile = join(
			downloadDirectoryForPath("/media/movie.mkv", "720p-mobile"),
			downloadPartialFileName("shared.mp4", "dl-shared-1"),
		);
		for (const path of [byPathFile, partialFile]) {
			mkdirSync(join(path, ".."), { recursive: true });
			writeFileSync(path, "x");
		}

		expect(await downloadsService.sweepExpired()).toEqual({ removed: 2 });

		expect(await downloadsRepository.findById("dl-shared-1")).toBeUndefined();
		expect(await downloadsRepository.findById("dl-shared-2")).toBeUndefined();
		expect(await fileExists(byPathFile)).toBe(false);
		expect(await fileExists(partialFile)).toBe(false);
	});

	test("keeps the shared by-path artifact while a recent completed row serves the same source", async () => {
		systemSettingsStore.setRuntimeValue("downloads.retentionDays", 14);
		await insertDownload({
			id: "dl-expired",
			status: "completed",
			mediaFileId: "file-2",
			sizeBytes: 5,
			fileName: "keep.mp4",
			updatedAt: daysAgo(30),
		});
		await insertDownload({
			id: "dl-survivor",
			status: "completed",
			profileId: "profile-2",
			mediaFileId: "file-2",
			sizeBytes: 5,
			fileName: "keep.mp4",
			updatedAt: new Date(),
		});
		const byPathFile = join(downloadDirectoryForPath("/media/other.mkv", "720p-mobile"), "keep.mp4");
		mkdirSync(join(byPathFile, ".."), { recursive: true });
		writeFileSync(byPathFile, "x");

		expect(await downloadsService.sweepExpired()).toEqual({ removed: 1 });

		expect(await downloadsRepository.findById("dl-expired")).toBeUndefined();
		expect(await downloadsRepository.findById("dl-survivor")).toMatchObject({ id: "dl-survivor" });
		expect(await fileExists(byPathFile)).toBe(true);
	});
});

describe("DownloadsService.sweepExpired source edge cases", () => {
	test("removes the expired episode row's artifact although a movie row shares its source path", async () => {
		await seedSeason();
		await db.client().insert(schema.mediaFiles).values({
			id: "file-movie-e1-path",
			libraryId: "lib-1",
			metadataId: "meta-1",
			movieId: "movie-1",
			fileName: "e1-movie.mkv",
			filePath: "/tv/e1.mkv",
			size: 600,
			duration: 1_500,
		});
		systemSettingsStore.setRuntimeValue("downloads.retentionDays", 14);
		await insertDownload({
			id: "dl-episode",
			status: "completed",
			mediaFileId: "ep-file-1",
			sizeBytes: 5,
			fileName: "episode.mp4",
			updatedAt: daysAgo(30),
		});
		await insertDownload({
			id: "dl-movie",
			status: "completed",
			profileId: "profile-2",
			mediaFileId: "file-movie-e1-path",
			sizeBytes: 5,
			fileName: "episode.mp4",
			updatedAt: new Date(),
		});
		const byPathFile = join(downloadDirectoryForPath("/tv/e1.mkv", "720p-mobile"), "episode.mp4");
		mkdirSync(join(byPathFile, ".."), { recursive: true });
		writeFileSync(byPathFile, "x");

		expect(await downloadsService.sweepExpired()).toEqual({ removed: 1 });

		expect(await downloadsRepository.findById("dl-episode")).toBeUndefined();
		expect(await downloadsRepository.findById("dl-movie")).toMatchObject({ id: "dl-movie" });
		expect(await fileExists(byPathFile)).toBe(false);
	});

	test("removes the expired movie row's artifact although an episode row shares its source path", async () => {
		await seedSeason();
		await db.client().insert(schema.mediaFiles).values({
			id: "file-movie-e1-path",
			libraryId: "lib-1",
			metadataId: "meta-1",
			movieId: "movie-1",
			fileName: "e1-movie.mkv",
			filePath: "/tv/e1.mkv",
			size: 600,
			duration: 1_500,
		});
		systemSettingsStore.setRuntimeValue("downloads.retentionDays", 14);
		await insertDownload({
			id: "dl-movie",
			status: "completed",
			mediaFileId: "file-movie-e1-path",
			sizeBytes: 5,
			fileName: "movie.mp4",
			updatedAt: daysAgo(30),
		});
		await insertDownload({
			id: "dl-episode",
			status: "completed",
			profileId: "profile-2",
			mediaFileId: "ep-file-1",
			sizeBytes: 5,
			fileName: "movie.mp4",
			updatedAt: new Date(),
		});
		const byPathFile = join(downloadDirectoryForPath("/tv/e1.mkv", "720p-mobile"), "movie.mp4");
		mkdirSync(join(byPathFile, ".."), { recursive: true });
		writeFileSync(byPathFile, "x");

		expect(await downloadsService.sweepExpired()).toEqual({ removed: 1 });

		expect(await downloadsRepository.findById("dl-movie")).toBeUndefined();
		expect(await downloadsRepository.findById("dl-episode")).toMatchObject({ id: "dl-episode" });
		expect(await fileExists(byPathFile)).toBe(false);
	});

	test("removes the legacy artifact of an expired row whose source file has no path", async () => {
		systemSettingsStore.setRuntimeValue("downloads.retentionDays", 14);
		await insertDownload({
			id: "dl-no-path",
			status: "completed",
			mediaFileId: "file-no-path",
			sizeBytes: 5,
			fileName: "gone.mp4",
			updatedAt: daysAgo(30),
		});
		mkdirSync(join(serverConfig.paths.downloads, "dl-no-path"), { recursive: true });
		writeFileSync(artifactPath("dl-no-path", "gone.mp4"), "x");

		expect(await downloadsService.sweepExpired()).toEqual({ removed: 1 });

		expect(await downloadsRepository.findById("dl-no-path")).toBeUndefined();
		expect(await fileExists(artifactPath("dl-no-path", "gone.mp4"))).toBe(false);
	});
});

describe("DownloadsService.sweepExpired failures and pages", () => {
	test("continues the sweep past a row whose removal fails", async () => {
		systemSettingsStore.setRuntimeValue("downloads.retentionDays", 14);
		for (const id of ["dl-first", "dl-broken", "dl-last"]) {
			await insertDownload({
				id,
				status: "completed",
				mediaFileId: "file-3",
				sizeBytes: 5,
				fileName: `${id}.mp4`,
				updatedAt: daysAgo(30),
			});
			mkdirSync(join(serverConfig.paths.downloads, id), { recursive: true });
			writeFileSync(artifactPath(id, `${id}.mp4`), "x");
		}
		const originalDelete = downloadsRepository.delete;
		spies.push(
			spyOn(downloadsRepository, "delete").mockImplementation(async (id: string) => {
				if (id === "dl-broken") throw new Error("simulated removal failure");
				return await originalDelete(id);
			}),
		);

		expect(await downloadsService.sweepExpired()).toEqual({ removed: 2 });

		expect(await downloadsRepository.findById("dl-first")).toBeUndefined();
		expect(await downloadsRepository.findById("dl-last")).toBeUndefined();
		expect(await downloadsRepository.findById("dl-broken")).toMatchObject({ id: "dl-broken" });
		expect(await fileExists(artifactPath("dl-first", "dl-first.mp4"))).toBe(false);
		expect(await fileExists(artifactPath("dl-broken", "dl-broken.mp4"))).toBe(false);
		expect(await fileExists(artifactPath("dl-last", "dl-last.mp4"))).toBe(false);
	});

	test("shutdown stops a sweep in flight and resolves only after it settles, leaving the gated page in place", async () => {
		systemSettingsStore.setRuntimeValue("downloads.retentionDays", 14);
		await db
			.client()
			.insert(schema.downloads)
			.values(
				Array.from({ length: 501 }, (_, index) => ({
					id: `dl-shutdown-${index}`,
					profileId: "profile-1",
					mediaFileId: "file-1",
					status: "completed" as const,
					updatedAt: daysAgo(30),
				})),
			);
		const originalFindExpired = downloadsRepository.findExpired;
		let releaseSecondPage: () => void = () => {
			// Replaced by the gate promise's resolver below.
		};
		const secondPageGate = new Promise<void>((resolve) => {
			releaseSecondPage = resolve;
		});
		let secondPageEntered = false;
		let findCalls = 0;
		spies.push(
			spyOn(downloadsRepository, "findExpired").mockImplementation(async (retentionDays: number, limit: number) => {
				findCalls++;
				if (findCalls === 2) {
					secondPageEntered = true;
					await secondPageGate;
				}

				return await originalFindExpired(retentionDays, limit);
			}),
		);
		const sweeping = downloadsService.sweepExpired().then(
			() => "resolved",
			(error: unknown) => error,
		);
		let shutdownResolved = false;
		try {
			await waitFor(() => secondPageEntered);

			const shuttingDown = downloadsService.shutdown().then(() => {
				shutdownResolved = true;
			});
			await Bun.sleep(0);
			// The sweep is still gated on its second page, so shutdown cannot be done yet.
			expect(shutdownResolved).toBe(false);

			releaseSecondPage();
			await shuttingDown;

			expect(shutdownResolved).toBe(true);
			expect(await sweeping).toBeInstanceOf(CancellationError);
			// The first page was removed before shutdown; the gated page's row stays.
			expect(await downloadsRepository.findByProfile("profile-1")).toHaveLength(1);
		} finally {
			releaseSecondPage();
			await downloadsService.shutdown();
			await sweeping;
		}
	});

	test("sweeps past a full page into the next page", async () => {
		systemSettingsStore.setRuntimeValue("downloads.retentionDays", 14);
		await db
			.client()
			.insert(schema.downloads)
			.values(
				Array.from({ length: 501 }, (_, index) => ({
					id: `dl-page-${index}`,
					profileId: "profile-1",
					mediaFileId: "file-1",
					status: "completed" as const,
					updatedAt: daysAgo(30),
				})),
			);

		expect(await downloadsService.sweepExpired()).toEqual({ removed: 501 });
		expect(await downloadsRepository.findByProfile("profile-1")).toEqual([]);
	});
});

describe("DownloadsService watched auto-delete", () => {
	async function markWatched(fileId: string, watchedAt: Date, profileId = "profile-1"): Promise<void> {
		await db.client().insert(schema.playbackProgress).values({
			profileId,
			mediaFileId: fileId,
			position: 1_500,
			duration: 1_500,
			completed: true,
			updatedAt: watchedAt,
		});
	}

	test("deletes a finished download watched longer ago than the configured window", async () => {
		systemSettingsStore.setRuntimeValue("downloads.autoDeleteWatchedDays", 14);
		await insertDownload({ id: "dl-old", status: "completed", sizeBytes: 5 });
		await markWatched("file-1", daysAgo(30));

		expect(await downloadsService.sweepAutoDeleteWatched()).toEqual({ removed: 1 });
		expect(await downloadsRepository.findById("dl-old")).toBeUndefined();
	});

	test("keeps a download whose watch finished inside the window", async () => {
		systemSettingsStore.setRuntimeValue("downloads.autoDeleteWatchedDays", 14);
		await insertDownload({ id: "dl-recent", status: "completed", sizeBytes: 5 });
		await markWatched("file-1", daysAgo(2));

		expect(await downloadsService.sweepAutoDeleteWatched()).toEqual({ removed: 0 });
		expect(await downloadsRepository.findById("dl-recent")).toMatchObject({ id: "dl-recent" });
	});

	test("keeps pinned downloads and drops the pin when the download is deleted", async () => {
		systemSettingsStore.setRuntimeValue("downloads.autoDeleteWatchedDays", 14);
		await insertDownload({ id: "dl-pinned", status: "completed", sizeBytes: 5 });
		await markWatched("file-1", daysAgo(30));
		await downloadsService.setPinnedForProfile("dl-pinned", "profile-1", true);

		expect(await downloadsService.sweepAutoDeleteWatched()).toEqual({ removed: 0 });
		expect(await downloadsRepository.findById("dl-pinned")).toMatchObject({ id: "dl-pinned" });
		expect((await downloadsService.list("profile-1")).data[0]).toMatchObject({ id: "dl-pinned", pinned: true });

		await downloadsService.delete("dl-pinned");
		expect(await db.client().select().from(schema.downloadPins)).toEqual([]);
	});

	test("keeps active downloads even when their watch record is old", async () => {
		systemSettingsStore.setRuntimeValue("downloads.autoDeleteWatchedDays", 14);
		await insertDownload({ id: "dl-active", status: "processing", sizeBytes: 5 });
		await insertDownload({ id: "dl-waiting", status: "pending", mediaFileId: "file-2" });
		await markWatched("file-1", daysAgo(30));
		await markWatched("file-2", daysAgo(30));

		expect(await downloadsService.sweepAutoDeleteWatched()).toEqual({ removed: 0 });
		expect((await downloadsRepository.findByProfile("profile-1")).map((row) => row.id).toSorted()).toEqual(["dl-active", "dl-waiting"]);
	});

	test("0 disables both the sweep and the preview", async () => {
		systemSettingsStore.setRuntimeValue("downloads.autoDeleteWatchedDays", 0);
		await insertDownload({ id: "dl-old", status: "completed", sizeBytes: 5 });
		await markWatched("file-1", daysAgo(30));

		expect(await downloadsService.sweepAutoDeleteWatched()).toEqual({ removed: 0 });
		expect(await downloadsService.previewAutoDeleteWatched("profile-1")).toEqual({ count: 0, retentionDays: 0 });
		expect(await downloadsRepository.findById("dl-old")).toMatchObject({ id: "dl-old" });
	});

	test("the preview counts only old, watched, unpinned, finished downloads", async () => {
		systemSettingsStore.setRuntimeValue("downloads.autoDeleteWatchedDays", 14);
		await insertDownload({ id: "dl-old-1", status: "completed", sizeBytes: 5 });
		await insertDownload({ id: "dl-old-2", status: "completed", sizeBytes: 5, mediaFileId: "file-2" });
		await insertDownload({ id: "dl-pinned", status: "completed", sizeBytes: 5, mediaFileId: "file-3" });
		await insertDownload({ id: "dl-recent", status: "completed", sizeBytes: 5, mediaFileId: "file-no-duration" });
		await insertDownload({ id: "dl-active", status: "pending", mediaFileId: "file-bad" });
		for (const fileId of ["file-1", "file-2", "file-3", "file-no-duration", "file-bad"]) {
			await markWatched(fileId, fileId === "file-no-duration" ? daysAgo(1) : daysAgo(30));
		}
		await downloadsService.setPinnedForProfile("dl-pinned", "profile-1", true);

		expect(await downloadsService.previewAutoDeleteWatched("profile-1")).toEqual({ count: 2, retentionDays: 14 });
		expect(await downloadsService.sweepAutoDeleteWatched()).toEqual({ removed: 2 });
		expect((await downloadsRepository.findByProfile("profile-1")).map((row) => row.id).toSorted()).toEqual([
			"dl-active",
			"dl-pinned",
			"dl-recent",
		]);
	});

	test("does not let a profile pin another profile's download", async () => {
		await insertDownload({ id: "dl-1", status: "completed" });

		await expect(downloadsService.setPinnedForProfile("dl-1", "profile-2", true)).rejects.toMatchObject({
			code: "download_not_found",
		});
		expect(await downloadsRepository.isPinned("dl-1")).toBe(false);
	});
});

describe("DownloadsService retry and quota", () => {
	test("retrying a failed job queues a new one with the same file and quality and drops the old row", async () => {
		await insertDownload({ id: "dl-1", status: "failed", quality: "1080p-high" });

		const view = await downloadsService.retryForRow(await downloadsService.ownedDownloadForProfile("dl-1", "profile-1"));

		expect(view).toMatchObject({ mediaFileId: "file-1", quality: "1080p-high" });
		expect(view.id).not.toBe("dl-1");
		expect(await downloadsRepository.findById("dl-1")).toBeUndefined();
		expect(await workerService.findActiveItem(downloadsProcessWorker.id, view.id)).toMatchObject({ id: expect.any(String) });
	});

	test("refuses to retry a completed download", async () => {
		await insertDownload({ id: "dl-1", status: "completed", sizeBytes: 5, fileName: "movie.mp4" });

		await expect(downloadsService.retryForRow(await downloadsService.ownedDownloadForProfile("dl-1", "profile-1"))).rejects.toMatchObject({
			code: "downloads.not_retryable",
			category: "conflict",
		});
		expect(await downloadsRepository.findByProfile("profile-1")).toHaveLength(1);
	});

	test("the list reports the storage the profile uses", async () => {
		systemSettingsStore.setRuntimeValue("downloads.maxStorageBytesPerProfile", 1000);
		await insertDownload({ id: "dl-1", status: "completed", sizeBytes: 42, fileName: "movie.mp4" });

		const listing = await downloadsService.list("profile-1");

		expect(listing.quota).toEqual({ usedBytes: 42, maxBytes: 1000 });
	});
});

describe("DownloadsService.listAllPage", () => {
	test("pages every profile's jobs with the status filter and counts every status", async () => {
		await insertDownload({ id: "dl-pending", status: "pending" });
		await insertDownload({ id: "dl-processing", status: "processing", profileId: "profile-2", mediaFileId: "file-2" });
		await insertDownload({ id: "dl-completed", status: "completed", sizeBytes: 5, fileName: "a.mp4", mediaFileId: "file-3" });
		await insertDownload({ id: "dl-failed-1", status: "failed", mediaFileId: "file-3" });
		await insertDownload({ id: "dl-failed-2", status: "failed", profileId: "profile-2", mediaFileId: "file-3" });
		await insertDownload({ id: "dl-cancelled", status: "cancelled", profileId: "profile-2", mediaFileId: "file-3" });

		const listing = await downloadsService.listAllPage({ page: 2, limit: 1, status: "failed" });

		expect(listing).toMatchObject({
			page: 2,
			limit: 1,
			total: 2,
			totalPages: 2,
			counts: { pending: 1, processing: 1, completed: 1, failed: 2, cancelled: 1 },
		});
		expect(listing.data).toHaveLength(1);
		expect(listing.data[0]).toMatchObject({ status: "failed" });
	});
});

describe("DownloadsService realtime frames", () => {
	const connectionIds: string[] = [];

	afterEach(() => {
		for (const connectionId of connectionIds.splice(0)) realtimeService.unregister(connectionId);
	});

	function connectProfile(connectionId: string, profileId: string): string[] {
		const messages: string[] = [];
		connectionIds.push(connectionId);
		realtimeService.register({
			connectionId,
			userId: "user-1",
			profileId,
			socket: {
				send: (message: string) => {
					messages.push(message);

					return 1;
				},
				close: () => undefined,
			},
		});

		return messages;
	}

	function framesOf(messages: string[]): Array<{ type: string; data: Record<string, unknown> }> {
		return messages.map((message) => {
			const frame: { type: string; data: Record<string, unknown> } = JSON.parse(message);

			return { type: frame.type, data: frame.data };
		});
	}

	test("reports one download progress frame per whole percent step", async () => {
		const owner = connectProfile("conn-progress-owner", "profile-1");
		await insertDownload({ id: "dl-progress" });
		// 36s of 3600s is 1%; 36.9s stays at 1%; 72s is 2%.
		fakeFfmpegWithProgress(["00:00:36.00", "00:00:36.90", "00:01:12.00"]);

		await downloadsService.process("dl-progress");
		await waitFor(() => framesOf(owner).filter((frame) => frame.type === "download:progress").length === 2);

		expect(framesOf(owner).filter((frame) => frame.type === "download:progress")).toEqual([
			{ type: "download:progress", data: { jobId: "dl-progress", percent: 1, state: "processing" } },
			{ type: "download:progress", data: { jobId: "dl-progress", percent: 2, state: "processing" } },
		]);
	});

	test("reports the completed state in a download updated frame", async () => {
		const owner = connectProfile("conn-terminal-owner", "profile-1");
		await insertDownload({ id: "dl-terminal" });
		fakeFfmpeg(0, (outputPath) => writeFileSync(outputPath, "video-bytes"));

		await downloadsService.process("dl-terminal");

		expect(framesOf(owner).filter((frame) => frame.type === "download:updated")).toEqual([
			{ type: "download:updated", data: { jobId: "dl-terminal", state: "completed" } },
		]);
		expect(await downloadsRepository.findById("dl-terminal")).toMatchObject({ status: "completed" });
	});

	test("sends a download update only to the owning profile", async () => {
		const owner = connectProfile("conn-routing-owner", "profile-1");
		const other = connectProfile("conn-routing-other", "profile-2");
		await insertDownload({ id: "dl-routing", status: "processing" });

		await downloadsService.markFailed("dl-routing", "download.ffmpeg_failed");

		expect(framesOf(owner)).toEqual([{ type: "download:updated", data: { jobId: "dl-routing", state: "failed" } }]);
		expect(other).toEqual([]);
	});
});
