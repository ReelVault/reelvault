import { afterEach, beforeEach, expect, test } from "bun:test";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { metadataRefreshWorker } from "@/workers/definitions/metadata/metadata-refresh.worker";
import { workerService } from "@/workers/worker.service";
import { insertMetadata } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { metadataRefreshQueueService } from "./metadata-refresh-queue.service";

const db = useTestDatabase();

beforeEach(() => {
	workerService.registry.register(metadataRefreshWorker);
});

afterEach(() => {
	workerService.registry.unregister(metadataRefreshWorker.id);
});

test("returns the stored operation id when queuing a full metadata refresh", async () => {
	await insertMetadata(db.client(), {
		id: "m-1",
		stableKey: "m-1",
		title: "Movie",
		type: "movie",
		releaseDate: "2020-01-01",
	});

	const queued = await metadataRefreshQueueService.queue({}, { actorUserId: "admin-1" });
	const operations = await db.client().select({ id: schema.workerOperations.id }).from(schema.workerOperations);

	expect(operations).toHaveLength(1);
	expect(queued?.operationId).toBe(operations[0]?.id);
	const jobs = await db.client().select({ operationId: schema.workerJobs.operationId }).from(schema.workerJobs);
	expect(jobs).toHaveLength(1);
	expect(jobs[0]?.operationId).toBe(queued?.operationId);
});
