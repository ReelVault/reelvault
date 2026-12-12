import { statfs } from "node:fs/promises";
import type { HealthStatus, SubsystemStatus } from "@reelvault/sdk/common";
import { env } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";
import { OLDEST_SERVED_API_CONTRACT } from "@/config/version.constants";
import { ffMpegService } from "@/integrations/ffmpeg/ffmpeg.service";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { getMemoryInfo } from "@/system/resource-allocator/host-metrics.reader";
import { resourceAllocator } from "@/system/resource-allocator.service";
import { MIB } from "@/utils/bytes/bytes.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

const HEALTH_CACHE_TTL_MS = 10_000;
/** Orchestrator readiness probes arrive far more often than health dashboards. */
export const READY_CACHE_TTL_MS = 1_000;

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

function resourceStatusFromUsage(name: string, usedPercent: number, freeLabel: string): SubsystemStatus {
	if (usedPercent >= 95) return { name, status: "unavailable", message: `Only ${freeLabel} (${usedPercent}% used)` };

	if (usedPercent >= 85) return { name, status: "degraded", message: `${freeLabel} (${usedPercent}% used)` };

	return { name, status: "healthy", message: freeLabel };
}

class HealthService {
	readonly serviceName = "HealthService";
	readonly logger = createLogger("HealthService");

	private readonly cache = new MemoryCache<HealthStatus>({ name: "health", ttlMs: HEALTH_CACHE_TTL_MS, maxSize: 1 });
	private readonly readyCache = new MemoryCache<HealthStatus>({ name: "health-ready", ttlMs: READY_CACHE_TTL_MS, maxSize: 1 });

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
			runSafely(this, "checkReady", async () => {
				const database = await this.checkDatabase();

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
		// Only checkDatabase/checkDisk can await (I/O); the rest are synchronous local reads.
		const [database, disk] = await Promise.all([this.checkDatabase(), this.checkDisk()]);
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

	private async checkDatabase(): Promise<SubsystemStatus> {
		try {
			await mediaRepository.ping();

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

	private async checkDisk(): Promise<SubsystemStatus> {
		const snapshot = resourceAllocator.getCurrentSnapshot();
		if (snapshot) {
			const freeGb = Math.max(0, snapshot.disk.totalGb - snapshot.disk.usedGb);

			return resourceStatusFromUsage("disk", snapshot.disk.percent, `${freeGb.toFixed(1)} GB free`);
		}

		try {
			const stats = await statfs(serverConfig.paths.transcodes);
			const totalGb = (stats.blocks * stats.bsize) / (1024 * MIB);
			const freeGb = (stats.bavail * stats.bsize) / (1024 * MIB);
			const usedPercent = Math.round(((totalGb - freeGb) / totalGb) * 100);

			return resourceStatusFromUsage("disk", usedPercent, `${freeGb.toFixed(1)} GB free`);
		} catch (error) {
			return this.unavailable("disk", error);
		}
	}

	private checkMemory(): SubsystemStatus {
		const snapshot = resourceAllocator.getCurrentSnapshot();
		if (snapshot) {
			const freeMb = Math.max(0, snapshot.memory.totalMb - snapshot.memory.usedMb);

			return resourceStatusFromUsage("memory", snapshot.memory.percent, `${freeMb} MB free`);
		}

		try {
			const mem = getMemoryInfo();
			const freeMb = Math.max(0, mem.totalMb - mem.usedMb);

			return resourceStatusFromUsage("memory", mem.percent, `${freeMb} MB free`);
		} catch (error) {
			return this.unavailable("memory", error);
		}
	}
}

export const healthService = new HealthService();
