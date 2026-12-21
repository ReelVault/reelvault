import { afterEach, beforeEach, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { safeParseJson } from "@/utils/text/json.utils";
import { metadataOrphanPurgeWorker } from "@/workers/definitions/metadata/metadata-orphan-purge.worker";
import { workerService } from "@/workers/worker.service";

import { insertMetadata, selectMetadata } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { queueMetadataOrphanPurge } from "./orphan-purge.queue.service";

const db = useTestDatabase();

beforeEach(() => {
	workerService.registry.register(metadataOrphanPurgeWorker);
});

afterEach(() => {
	workerService.registry.unregister(metadataOrphanPurgeWorker.id);
});

test("queues one retryable purge operation without deleting orphans in the request", async () => {
	await insertMetadata(db.client(), [
		{ id: "orphan-1", stableKey: "orphan-1", title: "One", type: "movie", releaseDate: "2020-01-01" },
		{ id: "orphan-2", stableKey: "orphan-2", title: "Two", type: "movie", releaseDate: "2020-01-01" },
	]);

	const queued = await queueMetadataOrphanPurge({ actorUserId: "admin-1" });

	const [operation] = await db.client().select().from(schema.workerOperations);
	const [job] = await db.client().select().from(schema.workerJobs);
	const remaining = await selectMetadata(db.client());

	expect(operation?.type).toBe("metadata-orphans-purge");
	expect(operation?.id).toBe(queued.operationId);
	expect({
		workerId: job?.workerId,
		operationId: job?.operationId,
		status: job?.status,
		attempts: job?.attempts,
		maxAttempts: job?.maxAttempts,
		data: safeParseJson(job?.data),
	}).toEqual({
		workerId: "metadata-orphans-purge",
		operationId: queued.operationId,
		status: "pending",
		attempts: 0,
		maxAttempts: 3,
		data: { actorUserId: "admin-1" },
	});
	expect(remaining.map((row) => row.id)).toEqual(["orphan-1", "orphan-2"]);
});

test("refuses a second purge while one is queued and leaves no empty operation", async () => {
	const first = await queueMetadataOrphanPurge();

	await expect(queueMetadataOrphanPurge()).rejects.toMatchObject({
		category: "conflict",
		code: "admin.metadata.orphan_purge_in_progress",
	});

	const operations = await db.client().select({ id: schema.workerOperations.id }).from(schema.workerOperations);
	expect(operations.map((row) => row.id)).toEqual([first.operationId]);
});
