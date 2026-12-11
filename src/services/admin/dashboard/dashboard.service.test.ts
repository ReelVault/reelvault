import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import type { AdminStats } from "@reelvault/sdk/common";
import { adminStatsRepository } from "@/repositories/admin/admin-stats.repository";
import { adminLogsService } from "@/services/admin/admin-logs/admin-logs.service";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { adminService } from "../admin.service";
import { dashboardView } from "./dashboard.service";

const forceFlags: boolean[] = [];
// The force flag handed to the composer is the invariant under test; the composer's own
// composition is covered by update-status.service.test.ts.
mockModuleWithRealExports("@/services/updates/update-status.service", {
	buildUpdateStatus: (forceCheck: boolean) => {
		forceFlags.push(forceCheck);

		return Promise.resolve({ installType: "dev", flavor: null });
	},
});

useTestDatabase();

const stats: AdminStats = {
	uptime: 1,
	memory: { rss: 1, heapTotal: 1, heapUsed: 1, external: 1, arrayBuffers: 1 },
	streaming: { activeSessions: 0 },
	timestamp: "2026-01-01T00:00:00.000Z",
};
const stubs: Array<{ restore(): void }> = [];

beforeEach(() => {
	forceFlags.length = 0;
	stubs.push(stubMethod(adminLogsService, "getLogs", () => Promise.resolve({ data: [], total: 0, page: 1, limit: 6 })));
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

afterAll(() => {
	restoreModuleMocks();
});

test("passes false to the update-status composer so the dashboard does not force a check", async () => {
	await dashboardView(async () => stats);

	expect(forceFlags).toEqual([false]);
});

test("dashboard, dashboard-view and stats share one cached aggregate snapshot", async () => {
	adminService.invalidateStatsCache();
	const media = { totalFiles: 12, totalSize: 819, moviesCount: 8, episodesCount: 4, withQualityCount: 2 };
	let mediaReads = 0;
	stubs.push(
		stubMethod(adminStatsRepository, "getMediaStats", () => {
			mediaReads++;

			return Promise.resolve(media);
		}),
	);

	const [dashboard, view, statsResponse] = await Promise.all([
		adminService.dashboard(),
		adminService.dashboardView(),
		adminService.stats(),
	]);

	// One full-table aggregate for all three admin GETs, with the counters unchanged.
	expect(mediaReads).toBe(1);
	expect(dashboard.stats.media).toEqual(media);
	expect(view.stats.media).toEqual(media);
	expect(statsResponse.media).toEqual(media);
});

test("a catalog write invalidation makes the next stats read recompute the counters", async () => {
	adminService.invalidateStatsCache();
	let reads = 0;
	stubs.push(
		stubMethod(adminStatsRepository, "getMediaStats", () => {
			reads++;

			return Promise.resolve({
				totalFiles: reads === 1 ? 7 : 9,
				totalSize: 819,
				moviesCount: 4,
				episodesCount: 2,
				withQualityCount: 1,
			});
		}),
	);

	const before = await adminService.stats();
	adminService.invalidateStatsCache();
	const after = await adminService.stats();

	expect(before).toMatchObject({ media: { totalFiles: 7 } });
	expect(after).toMatchObject({ media: { totalFiles: 9 } });
	expect(reads).toBe(2);
});
