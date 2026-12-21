import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { serverConfig } from "@/config/server/server.config";
import { imageProcessingService } from "@/modules/images/image-processing.service";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";
import { workerService } from "@/workers/worker.service";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { enqueueImageProcessing, enqueueManyImageProcessing, imageProcessingWorker, processImageTask } from "./image-processing.worker";

// The enqueue test reads the queued row back from the migrated test database.
useTestDatabase();

const activeStubs: Array<{ restore(): void }> = [];

beforeEach(() => {
	workerService.registry.register(imageProcessingWorker);
});

afterEach(() => {
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
	workerService.registry.unregister(imageProcessingWorker.id);
});

describe("image-processing worker", () => {
	test("routes each image target to the processor for its entity type", async () => {
		const calls: string[] = [];
		activeStubs.push(
			stubMethod(imageProcessingService, "processMetadata", () => {
				calls.push("metadata");

				return Promise.resolve(undefined);
			}),
			stubMethod(imageProcessingService, "processPerson", () => {
				calls.push("person");

				return Promise.resolve(undefined);
			}),
			stubMethod(imageProcessingService, "processSeason", (input: { seasonId: string }) => {
				calls.push(`season:${input.seasonId}`);

				return Promise.resolve(undefined);
			}),
			stubMethod(imageProcessingService, "processEpisode", (input: { episodeId: string }) => {
				calls.push(`episode:${input.episodeId}`);

				return Promise.resolve(undefined);
			}),
		);

		await expect(processImageTask({ kind: "person", personId: "person-1", urls: "url" })).resolves.toEqual({
			entityType: "person",
			entityId: "person-1",
		});
		await expect(processImageTask({ kind: "metadata", metadataId: "metadata-1", urls: [] })).resolves.toEqual({
			entityType: "metadata",
			entityId: "metadata-1",
		});
		await expect(
			processImageTask({ kind: "season", metadataId: "metadata-1", seasonId: "season-1", seasonNumber: "2", urls: "url" }),
		).resolves.toEqual({ entityType: "season", entityId: "season-1" });
		await expect(
			processImageTask({
				kind: "episode",
				metadataId: "metadata-1",
				episodeId: "episode-1",
				seasonNumber: "2",
				episodeNumber: "3",
				urls: "url",
			}),
		).resolves.toEqual({ entityType: "episode", entityId: "episode-1" });

		expect(calls).toEqual(["person", "metadata", "season:season-1", "episode:episode-1"]);
	});

	test("enqueues each entity under its own dedupe key, reference and configured priority", async () => {
		const priorities = serverConfig.workers.definitions.imageProcessing.priorities;

		// The enqueue returns the stored row, so the assertions below read the
		// job the queue wrote for each entity.
		expect(
			await enqueueImageProcessing({
				kind: "season",
				metadataId: "metadata-1",
				seasonId: "season-1",
				seasonNumber: "2",
				urls: "url",
			}),
		).toMatchObject({
			workerId: "image-processing",
			status: "pending",
			dedupeKey: "image-processing_season:season-1",
			referenceType: "season",
			referenceId: "season-1",
			priority: priorities.season,
		});
		expect(await enqueueImageProcessing({ kind: "person", personId: "person-1", urls: "url" })).toMatchObject({
			workerId: "image-processing",
			status: "pending",
			dedupeKey: "image-processing_person:person-1",
			referenceType: "person",
			referenceId: "person-1",
			priority: priorities.person,
		});
	});
});

describe("image-processing worker: batched person enqueue", () => {
	test("stores a batched person enqueue under one operation with each person's dedupe key, reference, priority and payload", async () => {
		const priorities = serverConfig.workers.definitions.imageProcessing.priorities;
		await workerOperationRepository.create({ id: "op-batch", type: "test" });

		const batch = await enqueueManyImageProcessing(
			[
				{ kind: "person", personId: "person-1", urls: "/p1.jpg" },
				{ kind: "person", personId: "person-2", urls: "/p2.jpg" },
			],
			{ operationId: "op-batch" },
		);

		expect(
			batch.map((item) => ({
				workerId: item.workerId,
				operationId: item.operationId,
				status: item.status,
				dedupeKey: item.dedupeKey,
				referenceType: item.referenceType,
				referenceId: item.referenceId,
				priority: item.priority,
				data: item.data,
			})),
		).toEqual([
			{
				workerId: "image-processing",
				operationId: "op-batch",
				status: "pending",
				dedupeKey: "image-processing_person:person-1",
				referenceType: "person",
				referenceId: "person-1",
				priority: priorities.person,
				data: '{"kind":"person","personId":"person-1","urls":"/p1.jpg"}',
			},
			{
				workerId: "image-processing",
				operationId: "op-batch",
				status: "pending",
				dedupeKey: "image-processing_person:person-2",
				referenceType: "person",
				referenceId: "person-2",
				priority: priorities.person,
				data: '{"kind":"person","personId":"person-2","urls":"/p2.jpg"}',
			},
		]);
		expect((await workerOperationRepository.findById("op-batch"))?.totalItems).toBe(2);
	});

	test("keeps one stored job for a person credited twice in one batch", async () => {
		await workerOperationRepository.create({ id: "op-batch", type: "test" });

		await enqueueManyImageProcessing(
			[
				{ kind: "person", personId: "person-1", urls: "/p1.jpg" },
				{ kind: "person", personId: "person-1", urls: "/p1.jpg" },
				{ kind: "person", personId: "person-2", urls: "/p2.jpg" },
			],
			{ operationId: "op-batch" },
		);

		const listed = await workerJobRepository.listItems({ workerId: "image-processing", limit: 10, offset: 0 });
		expect(listed.items).toHaveLength(2);
		expect(listed.items.map((item) => item.dedupeKey ?? "").toSorted((a, b) => a.localeCompare(b))).toEqual([
			"image-processing_person:person-1",
			"image-processing_person:person-2",
		]);
		expect((await workerOperationRepository.findById("op-batch"))?.totalItems).toBe(2);
	});

	test("keeps the already-pending person job and its payload when a batch re-enqueues that person", async () => {
		await workerOperationRepository.create({ id: "op-pre", type: "test" });
		await workerOperationRepository.create({ id: "op-batch", type: "test" });
		const pre = await enqueueImageProcessing({ kind: "person", personId: "person-2", urls: "/pre2.jpg" }, { operationId: "op-pre" });

		await enqueueManyImageProcessing(
			[
				{ kind: "person", personId: "person-1", urls: "/new1.jpg" },
				{ kind: "person", personId: "person-2", urls: "/new2.jpg" },
				{ kind: "person", personId: "person-3", urls: "/new3.jpg" },
			],
			{ operationId: "op-batch" },
		);

		const storedPre = await workerJobRepository.findItem(pre.id);
		expect(storedPre?.operationId).toBe("op-pre");
		expect(storedPre?.status).toBe("pending");
		expect(storedPre?.data).toBe('{"kind":"person","personId":"person-2","urls":"/pre2.jpg"}');
		expect((await workerJobRepository.listItems({ workerId: "image-processing", limit: 10, offset: 0 })).items).toHaveLength(3);
		expect((await workerOperationRepository.findById("op-batch"))?.totalItems).toBe(2);
	});
});

describe("image-processing worker: batched season and episode enqueue", () => {
	test("stores a batched season and episode enqueue under one operation with each task's dedupe key, reference, priority and payload", async () => {
		const priorities = serverConfig.workers.definitions.imageProcessing.priorities;
		await workerOperationRepository.create({ id: "op-batch", type: "test" });

		const batch = await enqueueManyImageProcessing(
			[
				{ kind: "season", metadataId: "metadata-1", seasonId: "season-1", seasonNumber: "1", urls: "/s1.jpg" },
				{ kind: "episode", metadataId: "metadata-1", episodeId: "episode-1", seasonNumber: "1", episodeNumber: "2", urls: "/e2.jpg" },
				{ kind: "season", metadataId: "metadata-1", seasonId: "season-2", seasonNumber: "2", urls: "/s2.jpg" },
			],
			{ operationId: "op-batch" },
		);

		expect(
			batch.map((item) => ({
				workerId: item.workerId,
				operationId: item.operationId,
				status: item.status,
				dedupeKey: item.dedupeKey,
				referenceType: item.referenceType,
				referenceId: item.referenceId,
				priority: item.priority,
				data: item.data,
			})),
		).toEqual([
			{
				workerId: "image-processing",
				operationId: "op-batch",
				status: "pending",
				dedupeKey: "image-processing_season:season-1",
				referenceType: "season",
				referenceId: "season-1",
				priority: priorities.season,
				data: '{"kind":"season","metadataId":"metadata-1","seasonId":"season-1","seasonNumber":"1","urls":"/s1.jpg"}',
			},
			{
				workerId: "image-processing",
				operationId: "op-batch",
				status: "pending",
				dedupeKey: "image-processing_episode:episode-1",
				referenceType: "episode",
				referenceId: "episode-1",
				priority: priorities.episode,
				data: '{"kind":"episode","metadataId":"metadata-1","episodeId":"episode-1","seasonNumber":"1","episodeNumber":"2","urls":"/e2.jpg"}',
			},
			{
				workerId: "image-processing",
				operationId: "op-batch",
				status: "pending",
				dedupeKey: "image-processing_season:season-2",
				referenceType: "season",
				referenceId: "season-2",
				priority: priorities.season,
				data: '{"kind":"season","metadataId":"metadata-1","seasonId":"season-2","seasonNumber":"2","urls":"/s2.jpg"}',
			},
		]);
		expect((await workerOperationRepository.findById("op-batch"))?.totalItems).toBe(3);
	});
});
