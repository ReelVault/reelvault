import { afterEach, expect, test } from "bun:test";
import type { AdminStats } from "@reelvault/sdk/common";
import type { LogTailEntry } from "@/services/admin/admin-logs/shared.types";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { collectDiagnosticsData } from "./collectors.service";

afterEach(() => restoreModuleMocks());

test("reads the bounded log tail once for both the raw lines and the error entries", async () => {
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

	const data = await collectDiagnosticsData();

	expect(reads).toBe(1);
	expect(data.logLines).toEqual(lines);
	expect(data.errorEntries).toMatchObject([{ levelName: "warn", msg: "[warn] disk nearly full" }]);
});
