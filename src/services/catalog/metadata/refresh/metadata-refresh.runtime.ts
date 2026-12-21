import { providerService } from "@/plugins/capabilities/provider.service";
import { metadataPersistenceRepository } from "@/repositories/catalog/metadata/metadata-persistence.repository";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import type { StoredRefreshValues } from "@/repositories/catalog/metadata/refresh-values.utils";
import { mapProviderLinks, seasonEpisodesFetcher } from "@/services/catalog/catalog.utils";
import { resolveMetadataLanguage } from "@/services/catalog/metadata/providers/library-metadata-language.resolver";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { PLUGIN_HOOK_NAMES, pluginHookBus } from "@/system/extensions/plugin.hooks";
import { enqueueImageProcessing, enqueueManyImageProcessing } from "@/workers/definitions/images/image-processing.worker";

import { MetadataRefreshService, type RefreshedMetadataValues } from "./metadata-refresh.service";
import { syncSeasonsAndEpisodes } from "./season-sync.utils";

/**
 * Writes the provider values of one refresh that differ from the stored title
 * and reports whether a row was rewritten. With `storedSnapshot` (the row as
 * loaded for this refresh) an unchanged refresh opens no transaction at all.
 */
export async function updateRefreshedMetadata(
	metadataId: string,
	values: Partial<RefreshedMetadataValues>,
	storedSnapshot?: StoredRefreshValues,
): Promise<boolean> {
	return await metadataRepository.updateChangedValues(metadataId, values, storedSnapshot);
}

export const metadataRefreshService = new MetadataRefreshService({
	findMetadata: async (metadataId) => await metadataRepository.findProviderDetails(metadataId),
	getLockedFields: async (metadataId) => await metadataRepository.getLockedFields(metadataId),
	resolveLanguage: async (metadataId) => await resolveMetadataLanguage(metadataId),
	fetchProviderDetails: async (providerId, type, externalId, _metadataId, language) =>
		await providerService.fetchDetailsByProvider(providerId, type, externalId, { language }),
	transformMetadata: (candidate) => pluginHookBus.run(PLUGIN_HOOK_NAMES.metadataSave, candidate),
	hasMetadataSaveHandlers: () => pluginHookBus.hasHandlers(PLUGIN_HOOK_NAMES.metadataSave),
	updateMetadata: updateRefreshedMetadata,
	syncCredits: (metadataId, providerName, metadata, lockedFields) => {
		return metadataPersistenceRepository.syncCredits(metadataId, providerName, metadata, lockedFields);
	},
	syncMetadataRelations: async (metadataId, providerName, metadata, lockedFields) => {
		await metadataPersistenceRepository.syncMetadataRelations(metadataId, providerName, metadata, lockedFields);
	},
	// Seasons and episodes in the same library language as the series details above.
	syncSeasonsAndEpisodes: async (metadataId, _providerName, metadata, providers, language) =>
		await syncSeasonsAndEpisodes(metadataId, metadata.seasons, seasonEpisodesFetcher(mapProviderLinks(providers), language)),
	publishRefreshed: (metadataId, correlationId) => pluginEventBus.publish("metadata.refreshed", { metadataId, correlationId }),
	enqueueImages: async (data, scheduling) => {
		await enqueueImageProcessing(data, scheduling);
	},
	enqueueManyImages: async (entries, scheduling) => {
		await enqueueManyImageProcessing(entries, scheduling);
	},
});
