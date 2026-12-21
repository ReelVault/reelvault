import { afterEach, beforeEach, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { providerService } from "@/plugins/capabilities/provider.service";
import { enqueueMetadataRefresh, metadataRefreshWorker, refreshMetadataTask } from "@/workers/definitions/metadata/metadata-refresh.worker";
import { workerService } from "@/workers/worker.service";

import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { insertMetadata, insertMetadataProviders, insertProviders } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { metadataRefreshQueueService } from "./metadata-refresh-queue.service";

const db = useTestDatabase();

beforeEach(() => {
	workerService.registry.register(metadataRefreshWorker);
});

const stubs: MethodStub[] = [];

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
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

test("a full scope request deduped onto a queued images job still runs the full refresh when that job picks up", async () => {
	await insertMetadata(db.client(), {
		id: "m-dedupe",
		stableKey: "m-dedupe",
		title: "Movie",
		type: "movie",
		releaseDate: "2020-01-01",
	});
	const [provider] = await insertProviders(db.client(), {
		stableKey: "tmdb-movie-dedupe",
		name: "tmdb",
		entityType: "movie",
		externalId: "42",
	});
	await insertMetadataProviders(db.client(), { metadataId: "m-dedupe", providerId: provider?.id ?? "" });
	stubs.push(
		stubMethod(providerService, "fetchDetailsByProvider", (_providerId: string, _type: string, externalId: string) =>
			Promise.resolve({ externalId, title: "Refreshed title", releaseDate: "2020-01-01" }),
		),
	);

	const job = await enqueueMetadataRefresh({ metadataId: "m-dedupe", scope: "images" });
	const queued = await metadataRefreshQueueService.queue({ metadataId: "m-dedupe", scope: "all" }, { actorUserId: "admin-1" });

	await refreshMetadataTask({ metadataId: "m-dedupe", scope: "images" });

	const [row] = await db.client().select({ title: schema.metadata.title }).from(schema.metadata).where(eq(schema.metadata.id, "m-dedupe"));
	expect(queued?.operationId).toBe(job.operationId ?? "");
	expect(row?.title).toBe("Refreshed title");
});
