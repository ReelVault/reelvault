import { describe, expect, test } from "bun:test";

import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";

import { insertWorkerOperations } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { librariesService } from "./libraries.service";

const { client } = useTestDatabase();

describe("getScanProgress", () => {
	test("reports one scan per library with its persisted phase and counters, preferring a running scan over a queued one", async () => {
		// The query returns the newest scan first, so the queued scan is seen before the running one, which must replace it.
		await insertWorkerOperations(client(), [
			{
				id: "scan-running",
				type: "library-scanning",
				referenceType: "library",
				referenceId: "lib-1",
				status: "running",
				progressPercent: 40,
				scanPhase: "enqueueing",
				totalFiles: 10,
				analyzedFiles: 10,
				changedFiles: 4,
				skippedFiles: 6,
				failedFiles: 0,
				createdAt: new Date(1_000_000),
			},
			{
				id: "scan-queued",
				type: "library-scanning",
				referenceType: "library",
				referenceId: "lib-1",
				status: "pending",
				scanPhase: "queued",
				createdAt: new Date(2_000_000),
			},
			{
				id: "scan-other",
				type: "library-scanning",
				referenceType: "library",
				referenceId: "lib-2",
				status: "pending",
				scanPhase: "queued",
				createdAt: new Date(3_000_000),
			},
		]);

		const progress = await librariesService.getScanProgress();

		expect(progress.data).toHaveLength(2);
		expect(progress.data).toContainEqual({
			libraryId: "lib-1",
			status: "running",
			progressPercent: 40,
			phase: "enqueueing",
			totalFiles: 10,
			analyzedFiles: 10,
			changedFiles: 4,
			skippedFiles: 6,
			failedFiles: 0,
		});
		expect(progress.data).toContainEqual({
			libraryId: "lib-2",
			status: "pending",
			progressPercent: null,
			phase: "queued",
			totalFiles: 0,
			analyzedFiles: 0,
			changedFiles: 0,
			skippedFiles: 0,
			failedFiles: 0,
		});
	});

	test("reads the counters a scan persisted before the server restarted", async () => {
		await insertWorkerOperations(client(), [
			{
				id: "scan-restarted",
				type: "library-scanning",
				referenceType: "library",
				referenceId: "lib-3",
				status: "running",
				scanPhase: "discovering",
			},
		]);
		await workerOperationRepository.writeScanProgress("scan-restarted", {
			phase: "enqueueing",
			totalFiles: 7,
			analyzedFiles: 7,
			changedFiles: 3,
			skippedFiles: 3,
			failedFiles: 1,
		});

		// A fresh read is the only thing a restarted server has: no in-memory state is involved.
		expect(await workerOperationRepository.findScanProgress("scan-restarted")).toEqual({
			phase: "enqueueing",
			totalFiles: 7,
			analyzedFiles: 7,
			changedFiles: 3,
			skippedFiles: 3,
			failedFiles: 1,
		});
		expect(await librariesService.getScanProgress()).toEqual({
			data: [
				{
					libraryId: "lib-3",
					status: "running",
					progressPercent: null,
					phase: "enqueueing",
					totalFiles: 7,
					analyzedFiles: 7,
					changedFiles: 3,
					skippedFiles: 3,
					failedFiles: 1,
				},
			],
		});
	});
});
