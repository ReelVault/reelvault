import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { WorkerHandlerContext } from "@reelvault/sdk/common";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { downloadsService } from "@/modules/downloads/downloads.service";
import { workerService } from "@/workers/worker.service";

import { noopLogger } from "../../../../tests/helpers/logger.helper";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { downloadsProcessWorker, enqueueDownloadsProcess } from "./downloads-process.worker";

// The queued job is written to the migrated test database and read back.
const db = useTestDatabase();
const stubs: MethodStub[] = [];

beforeEach(() => {
	workerService.registry.register(downloadsProcessWorker);
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	workerService.registry.unregister(downloadsProcessWorker.id);
});

function handlerContext(
	downloadId: string,
	updateProgress?: (percent: number) => Promise<void>,
): WorkerHandlerContext<{ downloadId: string }> {
	return {
		taskId: "task-1",
		workerId: "downloads-process",
		operationId: "operation-1",
		data: { downloadId },
		attempt: 1,
		signal: new AbortController().signal,
		logger: noopLogger(),
		updateProgress: updateProgress ?? (() => Promise.resolve()),
		extendTimeout: () => undefined,
	};
}

describe("enqueueDownloadsProcess", () => {
	test("enqueuing the same download twice keeps one active job", async () => {
		await enqueueDownloadsProcess("download-abc");
		await enqueueDownloadsProcess("download-abc");

		const jobs = await db.client().select().from(schema.workerJobs);
		expect(jobs).toHaveLength(1);
		expect(jobs[0]).toMatchObject({
			workerId: "downloads-process",
			status: "pending",
			priority: 0,
			dedupeKey: "download-abc",
			referenceType: "download",
			referenceId: "download-abc",
		});
	});
});

describe("downloads-process worker handler", () => {
	test("processes sequential download jobs and forwards progress", async () => {
		const processed: string[] = [];
		const progress: number[] = [];
		stubs.push(
			stubMethod(
				downloadsService,
				"process",
				async (downloadId: string, options: { updateProgress?: (percent: number) => Promise<void> }) => {
					processed.push(downloadId);
					await options.updateProgress?.(50);
				},
			),
		);

		await downloadsProcessWorker.handler(
			handlerContext("dl-1", (percent) => {
				progress.push(percent);

				return Promise.resolve();
			}),
		);
		await downloadsProcessWorker.handler(handlerContext("dl-2"));

		expect(processed).toEqual(["dl-1", "dl-2"]);
		expect(progress).toEqual([50]);
	});

	test("processes concurrent download jobs for different downloads", async () => {
		const processed: string[] = [];
		stubs.push(
			stubMethod(downloadsService, "process", (downloadId: string) => {
				processed.push(downloadId);

				return Promise.resolve();
			}),
		);

		await Promise.all([downloadsProcessWorker.handler(handlerContext("dl-a")), downloadsProcessWorker.handler(handlerContext("dl-b"))]);

		expect(processed.toSorted()).toEqual(["dl-a", "dl-b"]);
	});
});
