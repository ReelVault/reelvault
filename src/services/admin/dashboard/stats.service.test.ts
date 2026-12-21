import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import { env } from "@/config/env.config";
import { adminStatsRepository } from "@/repositories/admin/admin-stats.repository";
import { systemSettingsRepository } from "@/repositories/admin/system-settings.repository";
import { databaseBackupService } from "@/services/admin/database/database-backup.service";
import { clearRestoreResult, persistRestoreResult } from "@/services/admin/database/restore-result.service";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { workerService } from "@/workers/worker.service";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { clearWorkerStatsCache, computeStats } from "./stats.service";

const stubs: Array<{ restore(): void }> = [];
useTestDatabase();
const now = Date.parse("2026-01-01T12:00:00.000Z");

beforeEach(() => {
	clearWorkerStatsCache();
});

afterEach(() => {
	clearWorkerStatsCache();
	for (const stub of stubs.splice(0)) stub.restore();
	removeTreeSync(`${env.ROOT_DIR}/database-restore-result.json`);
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

describe("computeStats backup freshness and path warnings", () => {
	test("reports the latest verified backup age, last restore duration and stale path overrides", async () => {
		setSystemTime(new Date(now));
		stubs.push(
			stubMethod(databaseBackupService, "getLatestVerifiedBackupSummary", async () => ({ createdAt: "2026-01-01T11:00:00.000Z" })),
		);
		await persistRestoreResult(
			{
				fileName: "nightly.sqlite",
				actorUserId: "setup",
				operationId: "11111111-1111-4111-8111-111111111111",
				outcome: "completed",
				preRestoreBackup: "pre-restore.sqlite",
				preRestoreBackupPath: "/data/backups/pre-restore.sqlite",
				reverted: false,
				fingerprintMismatch: false,
				startedAt: "2026-01-01T11:58:00.000Z",
				durationMs: 120_000,
			},
			env.ROOT_DIR,
		);
		await systemSettingsRepository.setMany([{ key: "paths.backups", value: "/old/install/data/backups" }]);

		const stats = await computeStats();

		expect(stats.backup).toEqual({
			lastVerifiedAt: "2026-01-01T11:00:00.000Z",
			lastVerifiedAgeSeconds: 3600,
			lastRestore: {
				fileName: "nightly.sqlite",
				outcome: "completed",
				completedAt: "2026-01-01T12:00:00.000Z",
				durationMs: 120_000,
			},
		});
		expect(stats.pathWarnings).toEqual([
			{
				key: "paths.backups",
				value: "/old/install/data/backups",
				defaultPath: `${env.ROOT_DIR}/backups`,
			},
		]);
		await clearRestoreResult(env.ROOT_DIR);
	});
});
