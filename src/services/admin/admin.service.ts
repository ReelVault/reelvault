import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { AdminCacheStats, AdminDashboardViewResponse, AdminStats, Permission } from "@reelvault/sdk/common";
import { MINUTE } from "@/config/server/server.constants";
import { systemResourcesService } from "@/config/system-resources.service";
import { getOptimizedImageCacheDir } from "@/modules/images/image-cache-key.utils";
import { imageMaintenanceService } from "@/modules/images/image-maintenance.service";
import { resourceSettings } from "@/services/admin/admin-diagnostics/admin-resources.service";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { getMetadataProviderConfigurations } from "@/services/admin/metadata/metadata-providers/metadata-providers.service";
import { systemSettingsService } from "@/services/admin/settings/system-settings.service";
import { pluginAdminService } from "@/services/plugins/plugin-admin.service";
import { detachCatching, mapConcurrent } from "@/utils/async/promise.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { cacheRegistrySnapshot } from "@/utils/cache/memory-cache/cache-registry.registry";
import { directoryExists } from "@/utils/filesystem/directory.utils";
import { getFileStats } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { dashboardView } from "./dashboard/dashboard.service";
import { computeStats, measureDiskCaches } from "./dashboard/stats.service";

// Full-table COUNT/SUM triple (media_files/metadata/markers) — cheap data that
// only moves on scans and playback, so a poll every few seconds would just
// re-run the aggregate for nothing.
const STATS_CACHE_TTL_MS = 30_000;
const DISK_STATS_CACHE_TTL_MS = MINUTE;
/** A preview lists at most this many cache paths, so a large cache stays a small response. */
const IMAGE_CACHE_PREVIEW_PATH_LIMIT = 100;

interface ImageCachePurgeResult {
	dryRun: boolean;
	files: number;
	bytes: number;
	paths?: string[];
}

/** Enumerates the optimized copies without unlinking them, using the same directory as the real purge. */
async function previewOptimizedImageCache(): Promise<{ files: number; bytes: number; paths: string[] }> {
	const cacheDir = getOptimizedImageCacheDir();
	let names: string[] = [];
	if (await directoryExists(cacheDir)) names = await readdir(cacheDir);
	const ioConcurrency = systemResourcesService.getIoConcurrency();
	const entries = (
		await mapConcurrent(names, ioConcurrency, async (name) => {
			const path = join(cacheDir, name);
			const stats = await getFileStats(path);

			return stats?.isFile() ? { path, size: stats.size } : null;
		})
	).filter((entry): entry is { path: string; size: number } => entry !== null);

	return {
		files: entries.length,
		bytes: entries.reduce((sum, entry) => sum + entry.size, 0),
		paths: entries.slice(0, IMAGE_CACHE_PREVIEW_PATH_LIMIT).map((entry) => entry.path),
	};
}

class AdminService {
	readonly serviceName = "AdminService";
	readonly logger = createLogger("AdminService");

	private readonly statsCache = new MemoryCache<AdminStats>({ ttlMs: STATS_CACHE_TTL_MS, maxSize: 1, name: "admin-stats" });
	private readonly diskStatsCache = new MemoryCache<AdminCacheStats["disk"]>({
		ttlMs: DISK_STATS_CACHE_TTL_MS,
		maxSize: 1,
		name: "admin-cache-disk",
	});
	/** Last computed snapshot, kept after the TTL so a poll can be answered without recomputing. */
	private staleStats: AdminStats | null = null;
	private statsRefresh: Promise<void> | null = null;
	private statsGeneration = 0;

	/** Stats and whether they came from the stale snapshot. The dashboard and both admin routes share this cache. */
	async statsWithFreshness(): Promise<{ value: AdminStats; stale: boolean }> {
		const fresh = this.statsCache.get("stats");
		if (fresh) return { value: fresh, stale: false };

		if (this.staleStats) {
			this.startStatsRefresh();

			return { value: this.staleStats, stale: true };
		}

		return { value: await this.loadStats(), stale: false };
	}

	async stats(): Promise<AdminStats> {
		return (await this.statsWithFreshness()).value;
	}

	/** The in-flight background refresh, so a caller can await it without starting another. */
	peekStatsRefresh(): Promise<void> | null {
		return this.statsRefresh;
	}

	/** Drops the shared dashboard/stats snapshot after a catalog write; session counts follow the short TTL. */
	invalidateStatsCache(): void {
		this.statsGeneration++;
		this.statsCache.clear();
		this.staleStats = null;
		this.statsRefresh = null;
	}

	private async loadStats(): Promise<AdminStats> {
		const loaded = await this.statsCache.getOrSet("stats", () => computeStats());
		this.staleStats = loaded;

		return loaded;
	}

	private startStatsRefresh(): void {
		if (this.statsRefresh) return;

		this.logger.debug("Admin stats served stale; refreshing in the background");
		const generation = this.statsGeneration;
		const refresh = (async () => {
			try {
				// Hop through a macrotask so the synchronous aggregates run after the
				// stale response has flushed, not inside the triggering request.
				// awaits: sequential — the refresh must start after the stale response has flushed
				await new Promise<void>((resolve) => {
					const hop = setTimeout(resolve, 0);
					hop.unref();
				});
				const loaded = await computeStats();
				if (generation !== this.statsGeneration) return;

				this.statsCache.set("stats", loaded);
				this.staleStats = loaded;
			} finally {
				this.statsRefresh = null;
			}
		})();
		this.statsRefresh = refresh;
		detachCatching(refresh, (error) => this.logger.debug("Background admin stats refresh failed", { error }));
	}

	async cacheStats(): Promise<AdminCacheStats> {
		const disk = await this.diskStatsCache.getOrSet("disk", () => measureDiskCaches());

		return { timestamp: new Date().toISOString(), disk, memory: cacheRegistrySnapshot() };
	}

	/**
	 * Deletes the optimized image copies unless `dryRun` is set. A preview counts
	 * the same files the purge would unlink and leaves every one of them in place.
	 */
	async purgeImageCache(options: { dryRun?: boolean } = {}, context?: AdminAuditContext): Promise<ImageCachePurgeResult> {
		return await runSafely(this, "purgeImageCache", async () => {
			if (options.dryRun === true) return { dryRun: true, ...(await previewOptimizedImageCache()) };

			const result = await imageMaintenanceService.purgeOptimizedCache();
			this.diskStatsCache.clear();
			const preview = { dryRun: false as const, files: result.removedFiles, bytes: result.freedBytes };
			recordAuditSafe(
				{
					action: "delete",
					resourceType: "image_cache",
					resourceId: "optimized",
					after: { files: preview.files, bytes: preview.bytes },
					context,
				},
				this.logger,
			);

			return preview;
		});
	}

	async dashboard() {
		return await runSafely(this, "dashboard", async () => {
			const [stats, providers, plugins, settings] = await Promise.all([
				this.stats(),
				getMetadataProviderConfigurations(),
				pluginAdminService.list(),
				systemSettingsService.getAll(),
			]);

			return { stats, resources: resourceSettings(), providers, plugins, settings };
		});
	}

	dashboardView(permissions?: readonly Permission[]): Promise<AdminDashboardViewResponse> {
		return dashboardView(() => this.stats(), permissions);
	}
}

export const adminService = new AdminService();
