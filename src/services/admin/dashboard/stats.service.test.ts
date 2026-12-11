import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { adminStatsRepository } from "@/repositories/admin/admin-stats.repository";
import { workerService } from "@/workers/worker.service";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { clearWorkerStatsCache, computeStats } from "./stats.service";

const stubs: Array<{ restore(): void }> = [];
const now = Date.parse("2026-01-01T12:00:00.000Z");

beforeEach(() => {
	clearWorkerStatsCache();
});

afterEach(() => {
	clearWorkerStatsCache();
	for (const stub of stubs.splice(0)) stub.restore();
	setSystemTime();
});

describe("computeStats worker counters", () => {
	test("reads the worker queue scan once within its own short window", async () => {
		setSystemTime(new Date(now));
		let workerReads = 0;
		stubs.push(
			stubMethod(workerService, "getStats", () => {
				workerReads++;

				return Promise.resolve([]);
			}),
			stubMethod(adminStatsRepository, "getMediaStats", () =>
				Promise.resolve({
					totalFiles: 0,
					totalSize: 0,
					moviesCount: 0,
					episodesCount: 0,
					withQualityCount: 0,
				}),
			),
			stubMethod(adminStatsRepository, "getMetadataStats", () =>
				Promise.resolve({
					totalCount: 0,
					moviesCount: 0,
					tvShowsCount: 0,
					lowConfidenceCount: 0,
					missingTranslationCount: 0,
				}),
			),
			stubMethod(adminStatsRepository, "getMarkerStats", () =>
				Promise.resolve({
					totalCount: 0,
					introsCount: 0,
					creditsCount: 0,
					highlightsCount: 0,
					fromPluginsCount: 0,
				}),
			),
		);

		await computeStats();
		await computeStats();
		expect(workerReads).toBe(1);

		setSystemTime(new Date(now + 11_000));
		await computeStats();
		expect(workerReads).toBe(2);
	});
});
