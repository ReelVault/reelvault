import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { downloadsRepository } from "@/repositories/downloads/downloads.repository";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { downloadsProcessWorker } from "@/workers/definitions/downloads/downloads-process.worker";
import { workerService } from "@/workers/worker.service";

import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { downloadsService } from "./downloads.service";

const db = useTestDatabase();
const allowAccess = () => Promise.resolve();

beforeEach(async () => {
	workerService.registry.register(downloadsProcessWorker);
	await seedSeries();
});

afterEach(() => {
	workerService.registry.unregister(downloadsProcessWorker.id);
	systemSettingsStore.clearRuntimeValues();
	removeTreeSync(serverConfig.paths.downloads);
});

/** 13 regular episodes across two seasons, one special, one playable file per episode. */
async function seedSeries(): Promise<void> {
	const client = db.client();
	await client.insert(schema.users).values({ id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await client.insert(schema.profiles).values({ id: "profile-1", userId: "user-1", name: "Ann" });
	await client.insert(schema.libraries).values({ id: "lib-1", name: "TV", type: "tv_shows" });
	await client
		.insert(schema.metadata)
		.values({ id: "show-1", stableKey: "show-1", title: "Show", type: "tv_show", releaseDate: "2000-01-01" });
	await client.insert(schema.seasons).values([
		{ id: "season-0", stableKey: "show-1-s0", metadataId: "show-1", seasonNumber: 0 },
		{ id: "season-1", stableKey: "show-1-s1", metadataId: "show-1", seasonNumber: 1 },
		{ id: "season-2", stableKey: "show-1-s2", metadataId: "show-1", seasonNumber: 2 },
	]);

	const episodes: Array<typeof schema.episodes.$inferInsert> = [
		{ id: "ep-sp", stableKey: "show-1-s0e1", seasonId: "season-0", episodeNumber: 1, episodeType: "special" },
	];
	for (let number = 1; number <= 13; number++) {
		episodes.push({
			id: `ep-${number}`,
			stableKey: `show-1-ep-${number}`,
			seasonId: number <= 6 ? "season-1" : "season-2",
			episodeNumber: number <= 6 ? number : number - 6,
		});
	}
	await client.insert(schema.episodes).values(episodes);
	await client.insert(schema.mediaFiles).values(
		episodes.map((episode) => ({
			id: `file-${episode.id}`,
			libraryId: "lib-1",
			metadataId: "show-1",
			episodeId: episode.id,
			fileName: `${episode.id}.mkv`,
			filePath: `/tv/${episode.id}.mkv`,
			duration: 1_500,
			size: 100,
			isDefault: true,
		})),
	);
}

async function markWatched(episodeNumber: number, updatedAt = new Date()): Promise<void> {
	await db
		.client()
		.insert(schema.playbackProgress)
		.values({
			profileId: "profile-1",
			mediaFileId: `file-ep-${episodeNumber}`,
			position: 1_500,
			duration: 1_500,
			completed: true,
			updatedAt,
		});
}

async function insertDownload(episodeNumber: number): Promise<void> {
	await db
		.client()
		.insert(schema.downloads)
		.values({
			profileId: "profile-1",
			mediaFileId: `file-ep-${episodeNumber}`,
			status: "completed",
			sizeBytes: 100,
		});
}

describe("DownloadsService.smartDownloadPlan", () => {
	test("starts at the literal first unwatched episode, not after the most recently watched one", async () => {
		await markWatched(5);

		const plan = await downloadsService.smartDownloadPlan("profile-1", { metadataId: "show-1" });

		expect(plan.queue.map((item) => item.episodeId)).toEqual(["ep-1", "ep-2", "ep-3"]);
		expect(plan.queue[0]).toMatchObject({ seasonNumber: 1, episodeNumber: 1 });
	});

	test("orders across the season boundary in season then episode order", async () => {
		for (let number = 1; number <= 6; number++) await markWatched(number);

		const plan = await downloadsService.smartDownloadPlan("profile-1", { metadataId: "show-1", limit: 3 });

		expect(plan.queue.map((item) => item.episodeId)).toEqual(["ep-7", "ep-8", "ep-9"]);
		expect(plan.queue[0]).toMatchObject({ seasonNumber: 2, episodeNumber: 1 });
	});

	test("bounds the window and grows it with the requested limit", async () => {
		const defaultPlan = await downloadsService.smartDownloadPlan("profile-1", { metadataId: "show-1" });
		const largerPlan = await downloadsService.smartDownloadPlan("profile-1", { metadataId: "show-1", limit: 5 });

		expect(defaultPlan.queue).toHaveLength(3);
		expect(largerPlan.queue.map((item) => item.episodeId)).toEqual(["ep-1", "ep-2", "ep-3", "ep-4", "ep-5"]);
	});

	test("counts downloaded/total and skips both watched and already downloaded episodes", async () => {
		await markWatched(1);
		await insertDownload(2);

		const plan = await downloadsService.smartDownloadPlan("profile-1", { metadataId: "show-1" });

		expect(plan).toMatchObject({ total: 13, downloaded: 1, remaining: 12, progress: "1/13" });
		expect(plan.queue.map((item) => item.episodeId)).toEqual(["ep-3", "ep-4", "ep-5"]);
	});

	test("excludes specials from the plan", async () => {
		const plan = await downloadsService.smartDownloadPlan("profile-1", { metadataId: "show-1" });

		expect(plan.total).toBe(13);
		expect(plan.queue.some((item) => item.episodeId === "ep-sp")).toBe(false);
	});

	test("stops the window at the free storage limit", async () => {
		systemSettingsStore.setRuntimeValue("downloads.maxStorageBytesPerProfile", 250);

		const plan = await downloadsService.smartDownloadPlan("profile-1", { metadataId: "show-1", limit: 5 });

		expect(plan.queue.map((item) => item.episodeId)).toEqual(["ep-1", "ep-2"]);
	});

	test("is a no-op when every episode is watched", async () => {
		for (let number = 1; number <= 13; number++) await markWatched(number);

		const plan = await downloadsService.smartDownloadPlan("profile-1", { metadataId: "show-1" });

		expect(plan).toMatchObject({ total: 13, downloaded: 0, remaining: 13, progress: "0/13" });
		expect(plan.queue).toEqual([]);
	});

	test("refuses the plan when a queued file lives in a downloads-disabled library path", async () => {
		await db
			.client()
			.insert(schema.libraryPaths)
			.values({ id: "path-tv", libraryId: "lib-1", stableKey: "path-tv", path: "/tv", downloadsPolicy: "disabled" });

		await expect(downloadsService.smartDownloadPlan("profile-1", { metadataId: "show-1" })).rejects.toMatchObject({
			category: "forbidden",
			code: "downloads.disabled",
		});
	});

	test("refuses a movie, which has no episode window", async () => {
		const client = db.client();
		await client
			.insert(schema.metadata)
			.values({ id: "movie-1", stableKey: "movie-1", title: "Movie", type: "movie", releaseDate: "2001-01-01" });

		await expect(downloadsService.smartDownloadPlan("profile-1", { metadataId: "movie-1" })).rejects.toMatchObject({
			code: "downloads.smart.not_series",
		});
	});
});

describe("DownloadsService.queueSmartDownloads", () => {
	test("enqueues the window through the download runner with the requested quality", async () => {
		systemSettingsStore.setRuntimeValue("downloads.maxConcurrentPerProfile", 3);

		const result = await downloadsService.queueSmartDownloads("profile-1", { metadataId: "show-1", quality: "480p-low" }, allowAccess);

		expect(result.results).toEqual([
			{ id: "ep-1", status: "ok" },
			{ id: "ep-2", status: "ok" },
			{ id: "ep-3", status: "ok" },
		]);
		const rows = await downloadsRepository.findByProfile("profile-1");
		expect(rows.map((row) => row.mediaFileId).toSorted()).toEqual(["file-ep-1", "file-ep-2", "file-ep-3"]);
		expect(rows.every((row) => row.quality === "480p-low")).toBe(true);
		for (const row of rows) {
			expect(await workerService.findActiveItem(downloadsProcessWorker.id, row.id)).toMatchObject({ id: expect.any(String) });
		}
	});

	test("starts only the oldest queued episode in the single running slot after the smart queue", async () => {
		systemSettingsStore.setRuntimeValue("downloads.maxConcurrentPerProfile", 1);

		const result = await downloadsService.queueSmartDownloads("profile-1", { metadataId: "show-1" }, allowAccess);

		expect(result.results).toEqual([
			{ id: "ep-1", status: "ok" },
			{ id: "ep-2", status: "ok" },
			{ id: "ep-3", status: "ok" },
		]);
		const rows = await downloadsRepository.findByProfile("profile-1");
		expect(rows).toHaveLength(3);
		expect(rows.every((row) => row.status === "pending")).toBe(true);
		const [oldest] = await downloadsRepository.findPendingByProfile("profile-1", 1);
		const started: string[] = [];
		for (const row of rows) {
			if (await workerService.findActiveItem(downloadsProcessWorker.id, row.id)) started.push(row.id);
		}
		expect(started).toHaveLength(1);
		expect(started[0]).toBe(oldest?.id);
	});

	test("rebuilding the queue continues FIFO without duplicating any download", async () => {
		const first = await downloadsService.queueSmartDownloads("profile-1", { metadataId: "show-1" }, allowAccess);

		const second = await downloadsService.queueSmartDownloads("profile-1", { metadataId: "show-1" }, allowAccess);

		const firstFiles = first.plan.queue.map((item) => item.mediaFileId);
		const secondFiles = second.plan.queue.map((item) => item.mediaFileId);
		expect(firstFiles).toEqual(["file-ep-1", "file-ep-2", "file-ep-3"]);
		expect(secondFiles).toEqual(["file-ep-4", "file-ep-5", "file-ep-6"]);
		expect(secondFiles.some((id) => firstFiles.includes(id))).toBe(false);
		const rows = await downloadsRepository.findByProfile("profile-1");
		expect(rows).toHaveLength(6);
		expect(new Set(rows.map((row) => row.mediaFileId)).size).toBe(6);
		expect(first.plan.progress).toBe("0/13");
		expect(second.plan.progress).toBe("3/13");
		expect((await downloadsService.smartDownloadPlan("profile-1", { metadataId: "show-1" })).progress).toBe("6/13");
	});

	test("reports every planned episode by the library refusal code and queues nothing from a disabled path", async () => {
		await db
			.client()
			.insert(schema.libraryPaths)
			.values({ id: "path-tv", libraryId: "lib-1", stableKey: "path-tv", path: "/tv", downloadsPolicy: "disabled" });

		const result = await downloadsService.queueSmartDownloads("profile-1", { metadataId: "show-1" }, allowAccess);

		expect(result.results).toEqual([
			{ id: "ep-1", status: "error", code: "downloads.disabled" },
			{ id: "ep-2", status: "error", code: "downloads.disabled" },
			{ id: "ep-3", status: "error", code: "downloads.disabled" },
		]);
		expect(await downloadsRepository.findByProfile("profile-1")).toEqual([]);
	});

	test("queues nothing and reports no outcomes for a completed series", async () => {
		for (let number = 1; number <= 13; number++) await markWatched(number);

		const result = await downloadsService.queueSmartDownloads("profile-1", { metadataId: "show-1" }, allowAccess);

		expect(result.results).toEqual([]);
		expect(await downloadsRepository.findByProfile("profile-1")).toEqual([]);
	});
});
