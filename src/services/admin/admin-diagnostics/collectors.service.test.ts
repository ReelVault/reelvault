import { afterEach, expect, test } from "bun:test";
import type { AdminStats } from "@reelvault/sdk/common";
import type { LogTailEntry } from "@/services/admin/admin-logs/admin-logs.types";
import type { StorageHealthSnapshot } from "@/system/storage-health.service";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { collectDiagnosticsData } from "./collectors.service";

const SNAPSHOT: StorageHealthSnapshot = {
	degradedRoots: [{ root: "/home/alice/bad-mount", failures: 6, distinctFiles: 3, reason: "read_timeout", remainingMs: 900_000 }],
	blockedFiles: [{ path: "/home/alice/bad-mount/a.mkv", failures: 2, reason: "read_timeout", remainingMs: 86_400_000 }],
};

function mockSources(): { readCount: () => number } {
	const lines = ["[warn] disk nearly full", "[info] all good"];
	const tail: LogTailEntry = {
		lines,
		parsed: [null, null],
		lowerLines: lines.map((line) => line.toLowerCase()),
		readOffset: 100,
		carry: "",
	};
	let reads = 0;
	mockModuleWithRealExports("@/services/admin/admin-logs/tail.utils", {
		readLogTailLines: () => {
			reads++;
			return Promise.resolve(tail);
		},
	});
	mockModuleWithRealExports("@/services/admin/admin.service", {
		adminService: {
			stats: async (): Promise<AdminStats> => ({
				timestamp: "2026-01-01T00:00:00.000Z",
				uptime: 0,
				streaming: { activeSessions: 0 },
				memory: { rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 },
			}),
		},
	});
	mockModuleWithRealExports("@/system/storage-health.service", { storageHealthService: { getSnapshot: () => SNAPSHOT } });

	return { readCount: () => reads };
}

afterEach(() => restoreModuleMocks());

test("reads the bounded log tail once for both the raw lines and the error entries", async () => {
	const { readCount } = mockSources();

	const data = await collectDiagnosticsData();

	expect(readCount()).toBe(1);
	expect(data.logLines).toEqual(["[warn] disk nearly full", "[info] all good"]);
	expect(data.errorEntries).toMatchObject([{ levelName: "warn", msg: "[warn] disk nearly full" }]);
});

test("places the storage-health snapshot in the system view", async () => {
	mockSources();

	const data = await collectDiagnosticsData();

	expect(data.system).toMatchObject({ storageHealth: SNAPSHOT });
});
