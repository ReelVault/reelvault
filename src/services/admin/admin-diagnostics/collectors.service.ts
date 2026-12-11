import type { AdminStats } from "@reelvault/sdk/common";
import { env } from "@/config/env.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { API_CONTRACT_VERSION, MIN_BUN_VERSION, SERVER_VERSION } from "@/config/version.constants";
import { adminService } from "@/services/admin/admin.service";
import { adminFfmpegCapabilitiesService } from "@/services/admin/admin-ffmpeg-capabilities.service";
import { readLogTailLines } from "@/services/admin/admin-logs/tail.utils";
import { adminLogsService } from "@/services/admin/admin-logs.service";
import { resourceAllocator } from "@/system/resource-allocator.service";
import { storageHealthService } from "@/system/storage-health.service";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { DIAGNOSTICS_ERROR_ENTRIES } from "./diagnostics.constants";
import type { DiagnosticsInput } from "./diagnostics.types";

/** Environment values safe to share with a support request; everything else stays out of the bundle. */
const VISIBLE_ENV_KEYS = [
	"NODE_ENV",
	"APP_PORT",
	"APP_SECURE",
	"APP_TRUSTED_PROXY_COUNT",
	"APP_SLOW_QUERY_LOG",
	"LOG_LEVEL",
	"OPENAPI_DOCS_ENABLED",
	"REELVAULT_AUTH_RATE_LIMIT_ENABLED",
] as const;

function buildEnvironmentView(): Record<string, string> {
	const view: Record<string, string> = {};
	for (const key of VISIBLE_ENV_KEYS) {
		const value = env[key];
		view[key] = value === undefined ? "unset" : String(value);
	}
	view.setupProtection = env.SETUP_TOKEN_ENABLED === "true" ? "enabled" : "disabled";

	return view;
}

function buildSystemView(): unknown {
	const snapshot = resourceAllocator.getCurrentSnapshot();
	return {
		version: {
			server: SERVER_VERSION,
			apiContract: API_CONTRACT_VERSION,
			minBun: MIN_BUN_VERSION,
			bun: process.versions.bun,
		},
		platform: { os: process.platform, arch: process.arch },
		environment: buildEnvironmentView(),
		hardware: {
			availableCores: systemResourcesService.detectAvailableCores(),
			totalMemoryKiB: systemResourcesService.getTotalMemoryKiB() ?? null,
			cpu: systemResourcesService.getMetrics(),
		},
		resources: snapshot ? { cpu: snapshot.cpu, memory: snapshot.memory, disk: snapshot.disk, pressure: snapshot.pressure } : null,
		alerts: resourceAllocator.getRecentAlerts(),
		storageHealth: storageHealthService.getSnapshot(),
	};
}

function buildFfmpegView(): unknown {
	const capabilities = adminFfmpegCapabilitiesService.getCapabilities();
	return {
		version: capabilities.version,
		binaryPath: capabilities.binaryPath,
		configuredHwaccel: capabilities.configured,
		effective: capabilities.effective,
		verification: capabilities.verification,
		decodeTest: capabilities.decodeTest,
		hwaccelApis: capabilities.hwaccelApis,
		hardwareEncoders: capabilities.hardwareEncoders,
		driDevice: capabilities.driDevice,
		toneMappingMethod: capabilities.toneMappingMethod,
		toneMapping: capabilities.toneMapping,
		toneMapAlgorithm: capabilities.toneMapAlgorithm,
	};
}

function buildActivityView(stats: AdminStats): unknown {
	return {
		generatedAt: stats.timestamp,
		uptimeSeconds: Math.round(stats.uptime),
		activeStreams: stats.streaming.activeSessions,
		workerJobs: stats.workers ?? { active: 0, waiting: 0, completed: 0, failed: 0 },
		processMemoryBytes: {
			rss: stats.memory.rss,
			heapUsed: stats.memory.heapUsed,
			heapLimit: stats.memory.heapLimit ?? null,
		},
	};
}

/** Gathers the bounded reads that make up one bundle; the request signal cancels a client disconnect. */
export async function collectDiagnosticsData(signal?: AbortSignal): Promise<DiagnosticsInput> {
	throwIfAborted(signal);

	// One bounded tail read serves both the raw log lines and the filtered error
	// entries; reading it twice stat and parse the same 2 MiB window on each call.
	const tail = await readLogTailLines();
	const [errorPage, stats] = await Promise.all([
		adminLogsService.getLogs({ level: "warn,error,fatal", limit: DIAGNOSTICS_ERROR_ENTRIES }, tail),
		adminService.stats(),
	]);
	throwIfAborted(signal);

	return {
		generatedAt: new Date().toISOString(),
		system: buildSystemView(),
		ffmpeg: buildFfmpegView(),
		activity: buildActivityView(stats),
		logLines: tail.lines,
		errorEntries: errorPage.data,
	};
}
