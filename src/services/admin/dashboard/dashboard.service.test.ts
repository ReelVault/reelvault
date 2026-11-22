import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import type { AdminStats } from "@reelvault/sdk/common";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { adminLogsService } from "../admin-logs.service";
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
