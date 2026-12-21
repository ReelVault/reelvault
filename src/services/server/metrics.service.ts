import { getHeapStatistics } from "node:v8";

import { env } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { API_CONTRACT_VERSION, SERVER_VERSION } from "@/config/version.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";
import { adminStatsRepository } from "@/repositories/admin/admin-stats.repository";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { playbackEventsRepository } from "@/repositories/playback/playback-events.repository";
import type { WorkerItemStats } from "@/repositories/workers/worker-jobs.types";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { databaseBackupService } from "@/services/admin/database/database-backup.service";
import { discoverRefreshMetrics } from "@/services/users/discover/discover-refresh.metrics";
import { discoverSnapshotStore } from "@/services/users/discover/discover-snapshot.store";
import { withTimeout } from "@/utils/async/promise.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { createLogger } from "@/utils/logging/logger.utils";

const logger = createLogger("MetricsService");

/** The backup summary lists the whole backups directory, so a scrape reads it at most once a minute… */
const LATEST_BACKUP_CACHE_TTL_MS = 60_000;
/** …and a dead backups mount costs a scrape two seconds, never the scrape itself. */
const LATEST_BACKUP_LOAD_TIMEOUT_MS = 2_000;
/** Each uncached source gets a bounded deadline so one slow aggregate cannot stall a scrape. */
const METRICS_SOURCE_TIMEOUT_MS = 5_000;

type LatestBackupSummary = Awaited<ReturnType<typeof databaseBackupService.getLatestBackupSummary>>;

/**
 * The latest-backup summary behind a short cache: listing the backups directory
 * on every scrape grows with the backup count and wedges on a dead mount. The
 * `last_backup_*` age tolerates a minute of staleness. Exported so tests can
 * reset the shared instance between scrapes.
 */
export const latestBackupSummaryCache = new MemoryCache<LatestBackupSummary>({
	ttlMs: LATEST_BACKUP_CACHE_TTL_MS,
	loadTimeoutMs: LATEST_BACKUP_LOAD_TIMEOUT_MS,
	maxSize: 1,
	name: "metrics-latest-backup",
});
const LABEL_ESCAPE_PATTERN = /[\\"\n]/g;

/** One scrape must not fail because a single source is unavailable; that source is simply omitted. */
async function read<T>(source: string, load: () => Promise<T>): Promise<T | undefined> {
	try {
		return await withTimeout(load(), METRICS_SOURCE_TIMEOUT_MS, `metrics source ${source}`);
	} catch (error) {
		logger.warn("Metrics source unavailable", { source, error });

		return undefined;
	}
}

function escapeLabelValue(value: string): string {
	return value.replaceAll(LABEL_ESCAPE_PATTERN, (character) => {
		if (character === "\n") return String.raw`\n`;
		if (character === '"') return `${String.raw`\\`}"`;

		return String.raw`\\`;
	});
}

function formatLabels(labels: Record<string, string>): string {
	const entries = Object.entries(labels);
	if (entries.length === 0) return "";

	return `{${entries.map(([name, value]) => `${name}="${escapeLabelValue(value)}"`).join(",")}}`;
}

/** Every series carries its own HELP/TYPE pair, as Prometheus text format requires. */
function gauge(name: string, help: string, value: number, labels: Record<string, string> = {}): string {
	return gaugeFamily(name, help, [{ labels, value }]);
}

/**
 * One metric family with several label series: HELP/TYPE may appear only once
 * per family, so a metric with label values is rendered in one call.
 */
function gaugeFamily(name: string, help: string, entries: ReadonlyArray<{ labels?: Record<string, string>; value: number }>): string {
	const series = entries.filter((entry) => Number.isFinite(entry.value));
	if (series.length === 0) return "";

	const lines = series.map((entry) => `${name}${formatLabels(entry.labels ?? {})} ${String(entry.value)}`);

	return `# HELP ${name} ${help}\n# TYPE ${name} gauge\n${lines.join("\n")}\n`;
}

/** Same shape as {@link gauge} for a monotonic total, so Prometheus `rate()` applies. */
function counter(name: string, help: string, value: number, labels: Record<string, string> = {}): string {
	if (!Number.isFinite(value)) return "";

	return `# HELP ${name} ${help}\n# TYPE ${name} counter\n${name}${formatLabels(labels)} ${String(value)}\n`;
}

function ageSeconds(timestamp: number, now: number): number {
	return Math.max(0, Math.round((now - timestamp) / 1000));
}

function countByStatus(rows: readonly WorkerItemStats[], status: WorkerItemStats["status"]): number {
	let total = 0;
	for (const row of rows) {
		if (row.status === status) total += row.count;
	}

	return total;
}

function discoverGauges(): string[] {
	const refresh = discoverRefreshMetrics.snapshot();
	const ages = discoverSnapshotStore.agesMs();

	return [
		gauge(
			"reelvault_discover_refresh_last_duration_ms",
			"Duration of the last background Discover snapshot refresh.",
			refresh.lastDurationMs ?? 0,
		),
		gauge("reelvault_discover_refresh_profiles_refreshed", "Profiles rebuilt in the last Discover refresh.", refresh.lastRefreshed),
		gauge("reelvault_discover_refresh_profiles_failed", "Profiles that failed in the last Discover refresh.", refresh.lastFailed),
		gauge(
			"reelvault_discover_snapshot_age_seconds",
			"Age of the oldest in-memory Discover snapshot.",
			ages.length === 0 ? 0 : Math.max(...ages) / 1000,
		),
	];
}

/** Renders the Prometheus exposition for the counters this server maintains already. */
export const metricsService = {
	async render(): Promise<string> {
		const now = Date.now();
		const memory = process.memoryUsage();
		const queryStats = databaseFactory.getQueryStats();
		const activeStreams = streamingManager.getActiveSessions();
		const streamCapacity = serverConfig.stream.maxSessions;

		const [libraryCount, mediaStats, metadataStats, workerRows, oldestPending, latestBackup, playbackEventCount] = await Promise.all([
			read("libraries", async () => await librariesRepository.count()),
			read("media stats", async () => await adminStatsRepository.getMediaStats()),
			read("metadata stats", async () => await adminStatsRepository.getMetadataStats()),
			read("worker stats", async () => await workerJobRepository.getStats()),
			read("oldest pending job", async () => await workerJobRepository.getOldestPendingCreatedAt()),
			read(
				"latest backup",
				async () =>
					await latestBackupSummaryCache.getOrSet("latest-backup", async () => await databaseBackupService.getLatestBackupSummary()),
			),
			read("playback events", async () => await playbackEventsRepository.count()),
		]);

		const lines = [
			gauge("reelvault_process_uptime_seconds", "Seconds since the server process started.", process.uptime()),
			gauge("reelvault_process_resident_memory_bytes", "Resident set size of the server process.", memory.rss),
			gauge("reelvault_process_heap_used_bytes", "Used V8 heap of the server process.", memory.heapUsed),
			gauge("reelvault_process_heap_total_bytes", "Total V8 heap of the server process.", memory.heapTotal),
			// Without the limit, heap_used cannot be turned into a usage alert.
			gauge("reelvault_process_heap_limit_bytes", "Heap size limit of the server process.", getHeapStatistics().heap_size_limit),
			gauge("reelvault_process_cpu_cores", "CPU cores available to the server process.", systemResourcesService.detectAvailableCores()),
			gauge("reelvault_streams_active", "Playback streams attached right now.", activeStreams),
			gauge("reelvault_streams_capacity", "Configured maximum number of concurrent playback streams.", streamCapacity),
			gauge("reelvault_db_slow_queries", "SQLite statements at or above the slow-query threshold since start.", queryStats.slowQueryCount),
		];

		if (libraryCount !== undefined) {
			lines.push(gauge("reelvault_libraries_total", "Configured media libraries.", libraryCount));
		}
		if (mediaStats !== undefined) {
			lines.push(
				gauge("reelvault_media_files_total", "Media files counted by the maintained catalog summary.", mediaStats.totalFiles ?? 0),
			);
		}
		if (metadataStats !== undefined) {
			lines.push(gauge("reelvault_metadata_total", "Metadata records in the catalog.", metadataStats.totalCount ?? 0));
		}
		if (playbackEventCount !== undefined) {
			lines.push(gauge("reelvault_playback_events_stored", "Recorded playback events kept in the database.", playbackEventCount));
		}

		// Like every other source: a failed read omits its series instead of reporting an empty queue.
		if (workerRows !== undefined) {
			lines.push(
				gauge("reelvault_worker_queue_pending", "Worker jobs waiting for a slot.", countByStatus(workerRows, "pending")),
				gauge("reelvault_worker_queue_running", "Worker jobs currently running.", countByStatus(workerRows, "running")),
				gauge("reelvault_worker_queue_failed", "Worker jobs in the failed state.", countByStatus(workerRows, "failed")),
			);
		}
		if (oldestPending !== undefined) {
			lines.push(
				gauge(
					"reelvault_worker_queue_oldest_pending_age_seconds",
					"Age of the oldest worker job still waiting for a slot.",
					ageSeconds(oldestPending.getTime(), now),
				),
			);
		}

		if (latestBackup) {
			const createdAt = Date.parse(latestBackup.createdAt);
			if (Number.isFinite(createdAt)) {
				lines.push(
					gauge("reelvault_last_backup_timestamp_seconds", "Creation time of the most recent database backup.", createdAt / 1000),
					gauge("reelvault_last_backup_age_seconds", "Age of the most recent database backup.", ageSeconds(createdAt, now)),
					gauge("reelvault_last_backup_status", "Manifest status of the most recent database backup.", 1, {
						status: latestBackup.status,
					}),
				);
			}
		}

		// The backup worker's own view: cheaper than reading backup files on every scrape.
		const heartbeat = databaseBackupService.getHeartbeat();
		if (heartbeat.lastRunAt !== null) {
			const lastRunAt = Date.parse(heartbeat.lastRunAt);
			if (Number.isFinite(lastRunAt)) {
				lines.push(
					gauge("reelvault_backup_worker_last_run_timestamp_seconds", "Last database backup worker run.", lastRunAt / 1000),
					gauge("reelvault_backup_worker_heartbeat_age_seconds", "Age of the last database backup worker run.", ageSeconds(lastRunAt, now)),
				);
			}
		}
		if (heartbeat.lastSuccessAt !== null) {
			const lastSuccessAt = Date.parse(heartbeat.lastSuccessAt);
			if (Number.isFinite(lastSuccessAt)) {
				lines.push(
					gauge(
						"reelvault_backup_worker_last_success_timestamp_seconds",
						"Last verified database backup worker run.",
						lastSuccessAt / 1000,
					),
				);
			}
		}

		lines.push(...discoverGauges());

		const pluginHosting = pluginRegistry.getRuntimeModeCounts();
		lines.push(
			gaugeFamily("reelvault_plugins_hosted", "Plugins loaded right now, by hosting mode.", [
				{ labels: { mode: "in-process" }, value: pluginHosting["in-process"] },
				{ labels: { mode: "worker" }, value: pluginHosting.worker },
			]),
			counter(
				"reelvault_plugin_worker_terminations_total",
				"Plugin Workers terminated since the server started.",
				pluginRegistry.getWorkerTerminations(),
			),
		);

		lines.push(
			gauge("reelvault_build_info", "Build and contract version of the running server.", 1, {
				version: SERVER_VERSION,
				api_contract_version: API_CONTRACT_VERSION,
				environment: env.NODE_ENV,
			}),
		);

		return lines.join("");
	},
};
