import type { HealthStatus, SubsystemStatus } from "@reelvault/sdk/common";

import { env } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";
import { OLDEST_SERVED_API_CONTRACT } from "@/config/version.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { ffMpegService } from "@/integrations/ffmpeg/ffmpeg.service";
import { resourceAllocator } from "@/system/resource-allocator.service";
import { getMemoryInfo } from "@/system/resource-allocator/host-metrics.reader";
import { withTimeout } from "@/utils/async/promise.utils";
import { MIB } from "@/utils/bytes/bytes.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { statfsWithTimeout } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

const HEALTH_CACHE_TTL_MS = 10_000;
/** Orchestrator readiness probes arrive far more often than health dashboards. */
export const READY_CACHE_TTL_MS = 1_000;
/**
 * Deadline for one disk reading in the no-snapshot fallback: a probe must answer
 * within it even on a dead mount, where the syscall itself never returns.
 */
const DISK_STATFS_TIMEOUT_MS = 2_000;
/**
 * Hard deadline for one cached health load, above the disk deadline it contains:
 * a load that never settles (a wedged probe) rejects and leaves the cache's
 * pending slot, so later callers retry instead of joining a dead promise forever.
 */
const HEALTH_LOAD_TIMEOUT_MS = 5_000;

/** The volume figures the disk subsystem is computed from. */
type DiskStats = Awaited<ReturnType<typeof statfsWithTimeout>>;
interface DiskReading {
	usedPercent: number;
	status: SubsystemStatus;
}
/** Reads the volume figures of a path; injectable so a hanging mount can be reproduced in a test. */
type DiskStatsReader = (path: string) => Promise<DiskStats>;

function readTranscodeDiskStats(path: string): Promise<DiskStats> {
	return statfsWithTimeout(path, DISK_STATFS_TIMEOUT_MS);
}

/**
 * Health responses are public, so they state only that a subsystem failed.
 * The raw error stays in the logs, where diagnostics belong.
 */
const UNAVAILABLE_MESSAGES = {
	database: "Database is unavailable",
	ffmpeg: "FFmpeg binary is unavailable",
	disk: "Disk status is unavailable",
	memory: "Memory status is unavailable",
} as const;
const READ_ONLY_DATABASE_MESSAGE = "Database is read-only";

interface ResourceThresholds {
	warningPercent: number;
	criticalPercent: number;
}

/**
 * The same bands the resource alerts use, so health, alerts and rescue never
 * disagree about a reading: memory has its own warning/critical settings, while
 * disk warns at its own threshold and is critical once memory is (the alert
 * severity rule in `thresholdAlerts`).
 */
function resourceThresholds(kind: "memory" | "disk"): ResourceThresholds {
	const { memoryThresholdPercent, memoryCriticalPercent, diskThresholdPercent } = serverConfig.resources;

	return kind === "memory"
		? { warningPercent: memoryThresholdPercent, criticalPercent: memoryCriticalPercent }
		: { warningPercent: diskThresholdPercent, criticalPercent: memoryCriticalPercent };
}

function resourceStatusFromUsage(name: string, usedPercent: number, freeLabel: string, thresholds: ResourceThresholds): SubsystemStatus {
	if (usedPercent >= thresholds.criticalPercent)
		return { name, status: "unavailable", message: `Only ${freeLabel} (${usedPercent}% used)` };

	if (usedPercent >= thresholds.warningPercent) return { name, status: "degraded", message: `${freeLabel} (${usedPercent}% used)` };

	return { name, status: "healthy", message: freeLabel };
}

export class HealthService {
	readonly serviceName = "HealthService";
	readonly logger = createLogger("HealthService");

	private readonly readDiskStats: DiskStatsReader;
	private readonly cache = new MemoryCache<HealthStatus>({
		name: "health",
		ttlMs: HEALTH_CACHE_TTL_MS,
		maxSize: 1,
		loadTimeoutMs: HEALTH_LOAD_TIMEOUT_MS,
	});
	private readonly readyCache = new MemoryCache<HealthStatus>({
		name: "health-ready",
		ttlMs: READY_CACHE_TTL_MS,
		maxSize: 1,
		loadTimeoutMs: HEALTH_LOAD_TIMEOUT_MS,
	});

	/** `readDiskStats` supplies the fallback disk reading; by default it is the bounded `statfs` of the transcodes path. */
	constructor(readDiskStats: DiskStatsReader = readTranscodeDiskStats) {
		this.readDiskStats = readDiskStats;
	}

	/** Test seam: both caches are process-wide, so cases must not inherit a warmed entry. */
	clearCaches(): void {
		this.cache.clear();
		this.readyCache.clear();
	}

	private unavailable(subsystem: keyof typeof UNAVAILABLE_MESSAGES, error: unknown): SubsystemStatus {
		this.logger.warn("Health probe failed", { subsystem, error });

		return { name: subsystem, status: "unavailable", message: UNAVAILABLE_MESSAGES[subsystem] };
	}

	check(options?: { fresh?: boolean }): Promise<HealthStatus> {
		if (options?.fresh) {
			return runSafely(this, "check", async () => this.buildHealthStatus());
		}

		return this.cache.getOrSet("health", () => runSafely(this, "check", () => this.buildHealthStatus()));
	}

	/** Readiness: only what the API cannot work without (the database), cached briefly for frequent orchestrator probes. */
	async checkReady(): Promise<HealthStatus> {
		return await this.readyCache.getOrSet("ready", () =>
			runSafely(this, "checkReady", () => {
				const database = this.checkDatabase();

				return {
					status: database.status === "healthy" ? "ok" : "degraded",
					timestamp: new Date().toISOString(),
					uptime: process.uptime(),
					environment: env.NODE_ENV,
					subsystems: [database],
					apiContractVersion: OLDEST_SERVED_API_CONTRACT,
				};
			}),
		);
	}

	private async buildHealthStatus(): Promise<HealthStatus> {
		// Only checkDisk can await (I/O); the database probe is synchronous SQLite.
		// The disk read starts first so it overlaps the rest.
		const diskPromise = this.checkDisk();
		const database = this.checkDatabase();
		const disk = await diskPromise;
		const subsystems = [database, this.checkFFmpeg(), disk, this.checkMemory()];

		const hasUnhealthy = subsystems.some((s) => s.status === "unavailable");
		const hasDegraded = subsystems.some((s) => s.status === "degraded");

		return {
			status: hasUnhealthy || hasDegraded ? "degraded" : "ok",
			timestamp: new Date().toISOString(),
			uptime: process.uptime(),
			environment: env.NODE_ENV,
			subsystems,
			apiContractVersion: OLDEST_SERVED_API_CONTRACT,
		};
	}

	private checkDatabase(): SubsystemStatus {
		try {
			// Synchronous by nature (SQLite), but the probe connection bounds the
			// lock wait, so a locked database fails fast instead of freezing health.
			const probe = databaseFactory.ping();
			if (probe === "read_only") {
				return { name: "database", status: "degraded", message: READ_ONLY_DATABASE_MESSAGE };
			}

			return { name: "database", status: "healthy" };
		} catch (error) {
			return this.unavailable("database", error);
		}
	}

	private checkFFmpeg(): SubsystemStatus {
		const available = ffMpegService.isAvailable();
		if (!available) {
			return { name: "ffmpeg", status: "unavailable", message: UNAVAILABLE_MESSAGES.ffmpeg };
		}

		return { name: "ffmpeg", status: "healthy" };
	}

	private async readDiskPath(path: string): Promise<DiskReading> {
		// Bounded here as well as inside the reader, so the probe answers (disk
		// unavailable) within the deadline even if the reading itself never settles.
		const stats = await withTimeout(this.readDiskStats(path), DISK_STATFS_TIMEOUT_MS, `statfs ${path}`);
		const totalGb = (stats.blocks * stats.bsize) / (1024 * MIB);
		const freeGb = (stats.bavail * stats.bsize) / (1024 * MIB);
		const usedPercent = Math.round(((totalGb - freeGb) / totalGb) * 100);

		return {
			usedPercent,
			status: resourceStatusFromUsage("disk", usedPercent, `${freeGb.toFixed(1)} GB free`, resourceThresholds("disk")),
		};
	}

	private worseDiskReading(left: DiskReading, right: DiskReading): DiskReading {
		const rank = { healthy: 0, degraded: 1, unavailable: 2 } as const;
		if (rank[right.status.status] !== rank[left.status.status]) {
			return rank[right.status.status] > rank[left.status.status] ? right : left;
		}

		return right.usedPercent > left.usedPercent ? right : left;
	}

	private async checkDisk(): Promise<SubsystemStatus> {
		const snapshot = resourceAllocator.getCurrentSnapshot();
		const dataPath = env.ROOT_DIR;
		const transcodePath = serverConfig.paths.transcodes;
		try {
			let transcodeReading: DiskReading;
			if (snapshot) {
				transcodeReading = {
					usedPercent: snapshot.disk.percent,
					status: resourceStatusFromUsage(
						"disk",
						snapshot.disk.percent,
						`${Math.max(0, snapshot.disk.totalGb - snapshot.disk.usedGb).toFixed(1)} GB free`,
						resourceThresholds("disk"),
					),
				};
			} else {
				transcodeReading = await this.readDiskPath(transcodePath);
			}
			if (dataPath === transcodePath) return transcodeReading.status;

			const dataReading = await this.readDiskPath(dataPath);

			return this.worseDiskReading(transcodeReading, dataReading).status;
		} catch (error) {
			return this.unavailable("disk", error);
		}
	}

	private checkMemory(): SubsystemStatus {
		const snapshot = resourceAllocator.getCurrentSnapshot();
		if (snapshot) {
			const freeMb = Math.max(0, snapshot.memory.totalMb - snapshot.memory.usedMb);

			return resourceStatusFromUsage("memory", snapshot.memory.percent, `${freeMb} MB free`, resourceThresholds("memory"));
		}

		try {
			const mem = getMemoryInfo();
			const freeMb = Math.max(0, mem.totalMb - mem.usedMb);

			return resourceStatusFromUsage("memory", mem.percent, `${freeMb} MB free`, resourceThresholds("memory"));
		} catch (error) {
			return this.unavailable("memory", error);
		}
	}
}

export const healthService = new HealthService();
