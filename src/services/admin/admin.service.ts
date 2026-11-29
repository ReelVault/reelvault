import type {
	AdminCacheStats,
	AdminDashboardViewResponse,
	AdminStats,
	Permission,
	PluginAdminStatus,
	PluginBulkStateBody,
	PluginBulkStateResult,
	PluginConfigExport,
	ResetPluginConfigBody,
	UpdatePluginUiSettingsBody,
} from "@reelvault/sdk/common";
import { MINUTE } from "@/config/server/server.constants";
import { imageMaintenanceService, type PurgeOptimizedCacheResult } from "@/modules/images/image-maintenance.service";
import type { AdminAuditContext } from "@/services/admin/audit-context.types";
import { pluginAdminService } from "@/services/plugins/plugin-admin.service";
import { createLogger } from "@/utils/logger.utils";
import { MemoryCache } from "@/utils/memory.cache";
import { cacheRegistrySnapshot } from "@/utils/memory-cache/cache-registry.registry";
import { detachCatching } from "@/utils/promise.utils";
import { runSafely } from "@/utils/safe-execute.utils";
import { resourceSettings } from "./admin-resources.service";
import { dashboardView } from "./dashboard/dashboard.service";
import { computeStats, measureDiskCaches } from "./dashboard/stats.service";
import { browseFilesystem } from "./filesystem/filesystem.service";
import {
	getMetadataProviderConfigurations,
	reorderMetadataProviderConfigurations,
	updateMetadataProviderConfiguration,
} from "./metadata-providers/metadata-providers.service";
import {
	exportPluginConfig,
	getPluginConfig,
	importPluginConfig,
	resetPluginConfig,
	updatePluginConfig,
} from "./plugins/plugin-config.service";
import {
	changePluginStatus,
	getPluginStatus,
	reloadAllPlugins,
	setPluginCspEnabled,
	setPluginPinned,
	setPluginsEnabled,
} from "./plugins/plugin-state.service";
import { getPluginUiSettings, resetPluginUiSettings, updatePluginUiSettings } from "./plugins/plugin-ui.service";
import { systemSettingsService } from "./system-settings.service";

// Full-table COUNT/SUM triple (media_files/metadata/markers) — cheap data that
// only moves on scans and playback, so a poll every few seconds would just
// re-run the aggregate for nothing.
const STATS_CACHE_TTL_MS = 30_000;
const DISK_STATS_CACHE_TTL_MS = MINUTE;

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

	private async loadStats(): Promise<AdminStats> {
		const loaded = await this.statsCache.getOrSet("stats", () => computeStats());
		this.staleStats = loaded;

		return loaded;
	}

	private startStatsRefresh(): void {
		if (this.statsRefresh) return;

		this.logger.debug("Admin stats served stale; refreshing in the background");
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

	/** Deletes the optimized image copies; the disk stats are measured again on the next read. */
	async purgeImageCache(): Promise<PurgeOptimizedCacheResult> {
		return await runSafely(this, "purgeImageCache", async () => {
			const result = await imageMaintenanceService.purgeOptimizedCache();
			this.diskStatsCache.clear();

			return result;
		});
	}

	async dashboard() {
		return await runSafely(this, "dashboard", async () => {
			const [stats, providers, plugins, settings] = await Promise.all([
				this.stats(),
				this.getMetadataProviderConfigurations(),
				this.plugins(),
				systemSettingsService.getAll(),
			]);

			return { stats, resources: resourceSettings(), providers, plugins, settings };
		});
	}

	dashboardView(permissions?: readonly Permission[]): Promise<AdminDashboardViewResponse> {
		return dashboardView(() => this.stats(), permissions);
	}

	pluginConfig(pluginId: string) {
		return getPluginConfig(pluginId);
	}

	updatePluginConfig(pluginId: string, updatedConfig: Record<string, unknown>, context?: AdminAuditContext) {
		return updatePluginConfig(pluginId, updatedConfig, context);
	}

	resetPluginConfig(pluginId: string, body: ResetPluginConfigBody, context?: AdminAuditContext) {
		return resetPluginConfig(pluginId, body.keys, context);
	}

	exportPluginConfig(pluginId: string) {
		return exportPluginConfig(pluginId);
	}

	importPluginConfig(pluginId: string, body: PluginConfigExport, context?: AdminAuditContext) {
		return importPluginConfig(pluginId, body, context);
	}

	setPluginsEnabled(body: PluginBulkStateBody, context?: AdminAuditContext): Promise<PluginBulkStateResult> {
		return setPluginsEnabled(body, context);
	}

	setPluginPinned(pluginId: string, pinned: boolean, context?: AdminAuditContext): Promise<PluginAdminStatus> {
		return setPluginPinned(pluginId, pinned, context);
	}

	setPluginCspEnabled(pluginId: string, enabled: boolean, context?: AdminAuditContext): Promise<PluginAdminStatus> {
		return setPluginCspEnabled(pluginId, enabled, context);
	}

	plugins(permissions?: readonly Permission[]): Promise<PluginAdminStatus[]> {
		return pluginAdminService.list(permissions);
	}

	reloadPlugins(context?: AdminAuditContext): Promise<PluginAdminStatus[]> {
		return reloadAllPlugins(context);
	}

	getPlugin(pluginId: string, permissions?: readonly Permission[]): Promise<PluginAdminStatus> {
		return getPluginStatus(pluginId, permissions);
	}

	enablePlugin(pluginId: string, context?: AdminAuditContext): Promise<PluginAdminStatus> {
		return changePluginStatus("enable", pluginId, context);
	}

	disablePlugin(pluginId: string, context?: AdminAuditContext): Promise<PluginAdminStatus> {
		return changePluginStatus("disable", pluginId, context);
	}

	reloadPlugin(pluginId: string, context?: AdminAuditContext): Promise<PluginAdminStatus> {
		return changePluginStatus("reload", pluginId, context);
	}

	getPluginUiSettings(pluginId: string) {
		return getPluginUiSettings(pluginId);
	}

	updatePluginUiSettings(pluginId: string, body: UpdatePluginUiSettingsBody, context?: AdminAuditContext) {
		return updatePluginUiSettings(pluginId, body, context);
	}

	resetPluginUiSettings(pluginId: string, context?: AdminAuditContext) {
		return resetPluginUiSettings(pluginId, context);
	}

	getMetadataProviderConfigurations() {
		return getMetadataProviderConfigurations();
	}

	updateMetadataProviderConfiguration(providerId: string, values: { priority?: number; enabled?: boolean }, context?: AdminAuditContext) {
		return updateMetadataProviderConfiguration(providerId, values, context);
	}

	reorderMetadataProviderConfigurations(providerIds: string[], context?: AdminAuditContext) {
		return reorderMetadataProviderConfigurations(providerIds, context);
	}

	browseFilesystem(requestedPath?: string) {
		return browseFilesystem(requestedPath);
	}
}

export const adminService = new AdminService();
