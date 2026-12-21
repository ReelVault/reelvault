import { expect, test } from "bun:test";

import { cleanupMetricsWorker } from "./cleanup-metrics.worker";

test("resource metric cleanup runs hourly so 24-hour retention rows are removed promptly", () => {
	expect(cleanupMetricsWorker.defaultTriggers).toEqual([{ id: "clean-metrics-hourly", type: "interval", intervalMinutes: 60 }]);
});
