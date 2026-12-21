import type { LibraryProviderPriority, MetadataProviderConfiguration } from "@reelvault/sdk/common";
import type { MetadataProvider } from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";
import { type MetadataProviderSetting, pluginProviderSettingsData } from "@/services/plugins/plugin-data.service";
import { toMap } from "@/utils/array/array.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { assertFound, DomainError } from "@/utils/errors/domain.errors";

/** Upper bound on cached per-library override sets (oldest entry is dropped first). */
const LIBRARY_OVERRIDES_CACHE_MAX_ENTRIES = 200;

/** A provider's priority: the library override first, then the server-wide setting, then the default. */
function priorityOf(
	providerId: string,
	settings: ReadonlyMap<string, MetadataProviderSetting>,
	overrides?: ReadonlyMap<string, LibraryProviderPriority>,
): number {
	return overrides?.get(providerId)?.priority ?? settings.get(providerId)?.priority ?? serverConfig.plugins.providers.defaultPriority;
}

class MetadataProviderSettingsService {
	private cachedOrdered?: { source: MetadataProvider[]; values: MetadataProvider[] } | undefined;
	private readonly cachedSettings = new MemoryCache<Map<string, MetadataProviderSetting>>({
		ttlMs: serverConfig.plugins.providers.settingsCacheTtlMs,
		maxSize: 1,
	});
	private readonly cachedLibraryOverrides = new MemoryCache<Map<string, LibraryProviderPriority>>({
		ttlMs: serverConfig.plugins.providers.settingsCacheTtlMs,
		maxSize: LIBRARY_OVERRIDES_CACHE_MAX_ENTRIES,
	});

	async getOrderedProviders(libraryId?: string): Promise<MetadataProvider[]> {
		const source = pluginRegistry.getProviders();
		if (!libraryId && this.cachedOrdered?.source === source) return this.cachedOrdered.values;

		const settings = await this.getSettings();
		let overrides: Map<string, LibraryProviderPriority> | undefined;
		if (libraryId) {
			overrides = await this.getLibraryOverrides(libraryId);
		}
		const values = source
			.filter((provider) => overrides?.get(provider.id)?.enabled ?? settings.get(provider.id)?.enabled ?? true)
			.toSorted((left, right) => {
				const priorityDifference = priorityOf(left.id, settings, overrides) - priorityOf(right.id, settings, overrides);

				return priorityDifference || left.id.localeCompare(right.id);
			});

		if (libraryId) return values;

		this.cachedOrdered = { source, values };

		return values;
	}

	/** Saves the full override set for one library (empty list clears overrides). */
	async setLibraryOverrides(libraryId: string, priorities: LibraryProviderPriority[]): Promise<void> {
		await pluginProviderSettingsData.replaceLibraryPriorities(libraryId, priorities);
		this.cachedLibraryOverrides.delete(libraryId);
	}

	async getLibraryOverrides(libraryId: string): Promise<Map<string, LibraryProviderPriority>> {
		return await this.cachedLibraryOverrides.getOrSet(libraryId, async () => {
			const rows = await pluginProviderSettingsData.listLibraryPriorities(libraryId);

			return new Map<string, LibraryProviderPriority>(
				rows.map((row) => [row.providerId, { providerId: row.providerId, priority: row.priority, enabled: row.enabled }]),
			);
		});
	}

	async getPriority(providerId: string): Promise<number> {
		return priorityOf(providerId, await this.getSettings());
	}

	async list(): Promise<MetadataProviderConfiguration[]> {
		const settings = await this.getSettings();
		const providers = pluginRegistry.getProviderStatus();

		return providers
			.map((provider) => ({
				...provider,
				priority: priorityOf(provider.id, settings),
				enabled: settings.get(provider.id)?.enabled ?? true,
			}))
			.toSorted((left, right) => left.priority - right.priority || left.id.localeCompare(right.id));
	}

	async update(providerId: string, values: { priority?: number; enabled?: boolean }): Promise<MetadataProviderConfiguration> {
		const provider = pluginRegistry.getProviderStatus().find((item) => item.id === providerId);
		assertFound(provider, "Metadata provider", providerId);
		await pluginProviderSettingsData.upsertMetadataProviderSetting(providerId, values);
		this.invalidateCache();
		const updated = (await this.list()).find((item) => item.id === providerId);
		assertFound(updated, "Metadata provider", providerId);

		return updated;
	}

	async reorder(providerIds: readonly string[]): Promise<MetadataProviderConfiguration[]> {
		const registered = new Set(pluginRegistry.getProviderStatus().map((provider) => provider.id));
		const unknown = providerIds.filter((providerId) => !registered.has(providerId));
		if (unknown.length > 0)
			throw new DomainError("validation", `Unknown metadata providers: ${unknown.join(", ")}`, {
				code: "metadata.providers_unknown",
				params: { providers: unknown.join(", ") },
			});

		await pluginProviderSettingsData.reorderMetadataProviders(providerIds);
		this.invalidateCache();

		return this.list();
	}

	invalidateCache(): void {
		this.cachedOrdered = undefined;
		this.cachedSettings.clear();
		this.cachedLibraryOverrides.clear();
	}

	private async getSettings(): Promise<Map<string, MetadataProviderSetting>> {
		return await this.cachedSettings.getOrSet("settings", async () => {
			const persistedSettings = await pluginProviderSettingsData.listMetadataProviderSettings();

			return toMap(persistedSettings, (setting) => setting.providerId);
		});
	}
}

export const metadataProviderSettingsService = new MetadataProviderSettingsService();
