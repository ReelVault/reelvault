import type { AdminResourcesResponse } from "@reelvault/sdk/common";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { resourceMetricsRepository } from "@/repositories/admin/resource-metrics.repository";
import { resourceAllocator } from "@/system/resource-allocator.service";
import { serverRescueService } from "@/system/server-rescue.service";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { buildCsvExport, toCsvLine } from "@/utils/text/csv.utils";
import { serializeDate } from "@/utils/time/time.utils";

const ALLOCATION_WORKER_IDS = [
	"imageProcessing",
	"mediaFileAnalysis",
	"mediaFileTechnicalRefresh",
	"metadataRefresh",
	"scanning",
	"transcode",
];

/** The history window of the resources page — matches the 24 h metric retention. */
export const RESOURCE_HISTORY_MAX_HOURS = 24;
const DEFAULT_RESOURCE_HOURS = 24;

const CSV_HEADER = "timestamp,cpuPercent,memoryPercent,diskPercent,pressure,activeWorkers";

export function resourceSettings() {
	return {
		monitoringEnabled: serverConfig.resources.monitoringEnabled,
		memoryThresholdPercent: serverConfig.resources.memoryThresholdPercent,
		diskThresholdPercent: serverConfig.resources.diskThresholdPercent,
		enableDynamicThrottling: serverConfig.resources.enableDynamicThrottling,
	};
}

export const adminResourcesService = {
	serviceName: "AdminResourcesService",
	logger: createLogger("AdminResourcesService"),

	async getResourcesView(hours = DEFAULT_RESOURCE_HOURS): Promise<AdminResourcesResponse> {
		return await runSafely(adminResourcesService, "getResourcesView", async () => {
			const [rawHistory, aggregates] = await Promise.all([
				resourceMetricsRepository.getHistory(hours),
				resourceMetricsRepository.getAggregates(hours),
			]);

			const current = resourceAllocator.getCurrentSnapshot();

			return {
				...(current ? { current } : {}),
				history: rawHistory.map((entry) => ({
					id: entry.id,
					timestamp: serializeDate(entry.createdAt),
					cpu: entry.cpuUsedPercent,
					memory: entry.memoryPercent,
					disk: entry.diskPercent,
					pressure: entry.pressure,
					workersJson: JSON.stringify(entry.activeWorkers),
				})),
				alerts: resourceAllocator.getRecentAlerts(),
				aggregates,
				config: resourceSettings(),
				systemCpu: systemResourcesService.getMetrics(),
				rescue: serverRescueService.getState(),
				workerAllocations: ALLOCATION_WORKER_IDS.map((id) => resourceAllocator.getWorkerAllocation(id)),
			};
		});
	},

	/** Every sample of the window, unthinned, as CSV or JSON for offline analysis. */
	exportHistory(hours = DEFAULT_RESOURCE_HOURS, format: "csv" | "json" = "csv") {
		return runSafely(adminResourcesService, "exportHistory", async () => {
			// An infinite point budget disables the chart thinning, so the export keeps every sample.
			const samples = await resourceMetricsRepository.getHistory(hours, Number.POSITIVE_INFINITY);
			const rows = samples.map((sample) => ({
				timestamp: serializeDate(sample.createdAt),
				cpuPercent: sample.cpuUsedPercent,
				memoryPercent: sample.memoryPercent,
				diskPercent: sample.diskPercent,
				pressure: sample.pressure,
				activeWorkers: JSON.stringify(sample.activeWorkers),
			}));
			const filename = `resources-${hours}h.${format}`;

			if (format === "json") {
				return { body: JSON.stringify(rows, null, 2), contentType: "application/json", filename };
			}

			const lines = rows.map((row) => toCsvLine(Object.values(row)));

			return buildCsvExport(CSV_HEADER, lines, filename);
		});
	},
};
