import type { ProviderMetadataResult } from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import type { AggregatedProviderLink } from "@/plugins/capabilities/metadata-aggregator.service";
import { metadataPersistenceRepository } from "@/repositories/catalog/metadata/metadata-persistence.repository";
import { PLUGIN_HOOK_NAMES, pluginHookBus } from "@/system/extensions/plugin.hooks";
import { mapConcurrent } from "@/utils/async/promise.utils";

import { applyMetadataCandidate, toMetadataCandidate, validatedProviderMetadata } from "./metadata-normalization.mapper";

export interface CreatedProviderMetadata {
	metadataId: string;
	metadata: ProviderMetadataResult;
	metadataStableKey: string | null;
	created: boolean;
	personImages: Array<{ personId: string; url: string }>;
}

/**
 * Shared provider→metadata creation path: runs the beforeMetadataSave hook,
 * applies the plugin candidate and persists the row. Callers own artwork
 * scheduling and the metadata.saved publish.
 */
export async function createFromProvider({
	type,
	providerName,
	providerMetadata,
	matchScore,
	providers,
}: {
	type: "movie" | "tv_show";
	providerName: string;
	providerMetadata: ProviderMetadataResult;
	matchScore?: number | undefined;
	providers?: readonly AggregatedProviderLink[] | undefined;
}): Promise<CreatedProviderMetadata> {
	let metadata: ProviderMetadataResult;
	if (pluginHookBus.hasHandlers(PLUGIN_HOOK_NAMES.metadataSave)) {
		const candidate = await pluginHookBus.run(PLUGIN_HOOK_NAMES.metadataSave, toMetadataCandidate(type, providerName, providerMetadata));
		metadata = applyMetadataCandidate(type, providerName, providerMetadata, candidate);
	} else {
		metadata = validatedProviderMetadata(providerMetadata);
	}
	const result = await metadataPersistenceRepository.createProviderMetadata({ type, providerName, providers, metadata, matchScore });

	return {
		metadataId: result.metadata.id,
		metadata,
		metadataStableKey: result.metadata.stableKey,
		created: result.created,
		personImages: result.personImages,
	};
}

/** Person portraits of one title, capped at the configured per-refresh limit. */
export function limitPersonImages(
	personImages: ReadonlyArray<{ personId: string; url: string }>,
): Array<{ personId: string; url: string }> {
	return personImages.slice(0, serverConfig.application.metadataPersonImageLimit);
}

/** Fans person portraits out through the caller's processor, bounded by the configured limit and enqueue concurrency. */
export async function processPersonImages(
	personImages: ReadonlyArray<{ personId: string; url: string }>,
	process: (image: { personId: string; url: string }) => Promise<unknown>,
): Promise<void> {
	await mapConcurrent(limitPersonImages(personImages), serverConfig.application.metadataImageEnqueueConcurrency, process);
}
