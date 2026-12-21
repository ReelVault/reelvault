import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";

import { rejectPluginHook } from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { FFmpegBuilder } from "@/integrations/ffmpeg/args/ffmpeg.builder";
import { ffMpegService } from "@/integrations/ffmpeg/ffmpeg.service";
import { downloadsRepository } from "@/repositories/downloads/downloads.repository";
import { detach } from "@/utils/async/promise.utils";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { useTestDatabase } from "../helpers/test-database.helper";
import { waitFor } from "../helpers/wait.helper";

const { pluginHookBus } = await import("@/system/extensions/plugin.hooks");
const { pluginEventBus } = await import("@/system/extensions/plugin.events");
const { downloadsService } = await import("@/modules/downloads/downloads.service");
const { runClaimedDownload } = await import("@/modules/downloads/download.runner");

const db = useTestDatabase();
const unsubscribers: Array<() => void> = [];
const spies: Array<{ mockRestore(): void }> = [];

beforeEach(async () => {
	const client = db.client();
	await client.insert(schema.users).values({ id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await client.insert(schema.profiles).values({ id: "profile-1", userId: "user-1", name: "Ann" });
	await client.insert(schema.libraries).values({ id: "lib-1", name: "Movies", type: "movies" });
	await client
		.insert(schema.metadata)
		.values({ id: "meta-1", stableKey: "movie-heat", title: "Heat", type: "movie", releaseDate: "1995-12-15" });
	await client.insert(schema.movies).values({ id: "movie-1", stableKey: "movie-heat", metadataId: "meta-1" });
	await client.insert(schema.mediaFiles).values({
		id: "file-1",
		libraryId: "lib-1",
		metadataId: "meta-1",
		movieId: "movie-1",
		size: 1_000,
		isDefault: true,
		fileName: "My.Movie.mkv",
		filePath: "/media/movie.mkv",
		duration: 3_600,
	});
});

afterEach(() => {
	for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
	for (const spy of spies.splice(0)) spy.mockRestore();
	removeTreeSync(serverConfig.paths.downloads);
});

/**
 * Stands in for the ffmpeg process only. `onRun` writes the output while the process runs; the process then exits
 * with `exitCode`. The runner's own finalization, storage and state checks run for real.
 */
function fakeFfmpeg(exitCode: number, onRun?: (outputPath: string) => Promise<void>): void {
	let exitHandler: Parameters<FFmpegBuilder["onExit"]>[0] | undefined;

	class FakeBuilder extends FFmpegBuilder {
		override input() {
			return this;
		}
		override outputArgs() {
			return this;
		}
		override onProgress() {
			return this;
		}
		override onExit(handler: NonNullable<Parameters<FFmpegBuilder["onExit"]>[0]>) {
			exitHandler = handler;

			return this;
		}
		override run(outputPath: string) {
			const proc = Bun.spawn({ cmd: ["true"], stdout: "ignore", stderr: "pipe" });
			detach(
				(async () => {
					await onRun?.(outputPath);
					exitHandler?.(proc, exitCode, null);
				})(),
			);

			return proc;
		}
	}

	spies.push(spyOn(ffMpegService, "create").mockImplementation(() => new FakeBuilder()));
}

describe("beforeDownloadQueue hook on prepare", () => {
	it("queues the quality a hook changes to", async () => {
		unsubscribers.push(
			pluginHookBus.register("download-plugin", "beforeDownloadQueue", ({ candidate }) => ({ ...candidate, quality: "480p-low" })),
		);

		const job = await downloadsService.prepare("profile-1", "file-1", "1080p-high");

		expect(job.quality).toBe("480p-low");
	});

	it("refuses a hook quality outside the qualities clients may request and queues nothing", async () => {
		unsubscribers.push(
			pluginHookBus.register("download-plugin", "beforeDownloadQueue", ({ candidate }) => ({ ...candidate, quality: "8k-lossless" })),
		);

		await expect(downloadsService.prepare("profile-1", "file-1", "1080p-high")).rejects.toMatchObject({
			category: "validation",
			code: "plugin.hook_candidate_invalid",
		});
		expect(await downloadsRepository.findByProfile("profile-1")).toEqual([]);
	});

	it("surfaces a hook rejection to the caller and queues nothing", async () => {
		unsubscribers.push(
			pluginHookBus.register("download-plugin", "beforeDownloadQueue", () => {
				rejectPluginHook("download quota reached");
			}),
		);

		await expect(downloadsService.prepare("profile-1", "file-1", "1080p-high")).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.hook_rejected",
		});
		expect(await downloadsRepository.findByProfile("profile-1")).toEqual([]);
	});

	it("queues the requested quality when no hook is registered", async () => {
		const job = await downloadsService.prepare("profile-1", "file-1", "1080p-high");

		expect(job.quality).toBe("1080p-high");
	});

	it("queues the default quality for an unknown requested quality when no hook is registered", async () => {
		const job = await downloadsService.prepare("profile-1", "file-1", "8k-lossless");

		expect(job.quality).toBe("720p-mobile");
	});
});

describe("download events", () => {
	const download: typeof schema.downloads.$inferInsert = {
		id: "dl-event",
		profileId: "profile-1",
		mediaFileId: "file-1",
		quality: "480p-low",
		status: "processing",
	};

	async function runDownload(): Promise<void> {
		const row = await downloadsRepository.findById("dl-event");
		if (!row) throw new Error("Expected the download row");
		await runClaimedDownload(
			{ logger: downloadsService.logger, abortHandles: new Map() },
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
	}

	it("announces a finished download with its ids once the completion is stored", async () => {
		await db.client().insert(schema.downloads).values(download);
		fakeFfmpeg(0, async (outputPath) => {
			await Bun.write(outputPath, "fake-mp4-bytes");
		});
		const received: Array<{ downloadId: string; profileId: string; mediaFileId: string }> = [];
		unsubscribers.push(
			pluginEventBus.on("event-observer", "download.completed", (payload) => {
				received.push({ downloadId: payload.downloadId, profileId: payload.profileId, mediaFileId: payload.mediaFileId });
			}),
		);

		await runDownload();
		await waitFor(() => received.length === 1);

		expect(received).toEqual([{ downloadId: "dl-event", profileId: "profile-1", mediaFileId: "file-1" }]);
		expect(await downloadsRepository.findById("dl-event")).toMatchObject({ status: "completed" });
	});

	it("announces a failed download with the reason it was stored under", async () => {
		await db.client().insert(schema.downloads).values(download);
		fakeFfmpeg(1);
		const received: Array<{ downloadId: string; reason: string }> = [];
		unsubscribers.push(
			pluginEventBus.on("event-observer", "download.failed", (payload) => {
				received.push({ downloadId: payload.downloadId, reason: payload.reason });
			}),
		);

		await runDownload();
		await waitFor(() => received.length === 1);

		expect(received).toEqual([{ downloadId: "dl-event", reason: "download.ffmpeg_failed" }]);
		expect(await downloadsRepository.findById("dl-event")).toMatchObject({ status: "failed" });
	});
});
