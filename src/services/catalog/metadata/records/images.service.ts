import type { ProviderMetadataResult } from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { imageProcessingService } from "@/modules/images/image-processing.service";
import { imageUploadService } from "@/modules/images/image-upload.service";
import { providerService } from "@/plugins/capabilities/provider.service";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { mapProviderLinks, runBulkItems, seasonEpisodesFetcher } from "@/services/catalog/catalog.utils";
import { metadataLog } from "@/services/catalog/metadata/metadata.logger";
import { resolveMetadataLanguage } from "@/services/catalog/metadata/providers/library-metadata-language.resolver";
import { metadataRefreshCoordinator } from "@/services/catalog/metadata/refresh/metadata-refresh.coordinator";
import { syncSeasonsAndEpisodes } from "@/services/catalog/metadata/refresh/season-sync.utils";
import { allowedMetadataIdsForProfile } from "@/services/users/ratings/profile-rating.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { toMap } from "@/utils/array/array.utils";
import { CancellationError, throwIfAborted } from "@/utils/async/cancellation.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { assertFound, DomainError } from "@/utils/errors/domain.errors";
import { type CatalogImageOption, type CatalogImageType, rankImageOptions } from "@/utils/images/image-storage.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { invalidateResponseCaches } from "./read-caches.utils";

/**
 * Retrieve poster, backdrop and logo options available from linked providers.
 * Options are ranked by the provider's own score (best first); unscored
 * candidates keep their provider order after the scored ones.
 */
export async function getImageOptions(metadataId: string, viewerProfileId?: string): Promise<CatalogImageOption[]> {
	return await runSafely(metadataLog, "getImageOptions", async () => {
		// A title above the profile ceiling is indistinguishable from a missing
		// one here as in getById, so its artwork options stay hidden too.
		if (!(await allowedMetadataIdsForProfile(viewerProfileId, [metadataId])).has(metadataId))
			assertFound(undefined, "Metadata", metadataId);

		const metadata = await metadataRepository.findProviderDetails(metadataId);
		assertFound(metadata, "Metadata", metadataId);
		const providers = metadata.providers.filter((provider) => provider.entityType === metadata.type);
		const options = await mapConcurrent(providers, serverConfig.application.metadataImageProviderConcurrency, async (provider) =>
			(await providerService.fetchImagesByProvider(provider.name, metadata.type, provider.externalId)).map((image) => ({
				providerId: provider.name,
				providerName: provider.name,
				externalId: provider.externalId,
				...image,
			})),
		);

		return rankImageOptions(options.flat());
	});
}

/**
 * Select and download a specific candidate image from a provider.
 */
export async function selectImage(
	metadataId: string,
	selection: { providerId: string; type: CatalogImageType; url: string },
	context?: AdminAuditContext,
): Promise<{ success: true }> {
	return await runSafely(metadataLog, "selectImage", async () => {
		const metadata = await metadataRepository.findProviderDetails(metadataId);
		assertFound(metadata, "Metadata", metadataId);
		const providerMap = toMap(metadata.providers, (p) => `${p.name}:${p.entityType}`);
		const provider = providerMap.get(`${selection.providerId}:${metadata.type}`);
		if (!provider)
			throw new DomainError("validation", "Selected provider is not linked to this metadata", { code: "metadata.provider_not_linked" });

		// The request body URL is never trusted: only artwork the provider
		// actually offers (re-resolved now) may be downloaded.
		const offered = await providerService.fetchImagesByProvider(provider.name, metadata.type, provider.externalId);
		const isOffered = offered.some((image) => image.type === selection.type && image.url === selection.url);
		if (!isOffered)
			throw new DomainError("validation", "Selected image is not offered by this provider", { code: "metadata.image_not_offered" });

		await imageProcessingService.replaceMetadataImage(metadataId, selection.type, selection.url);
		invalidateResponseCaches();

		recordAuditSafe(
			{
				action: "update",
				resourceType: "metadata_image",
				resourceId: metadataId,
				after: selection,
				context,
			},
			metadataLog.logger,
		);

		return { success: true as const };
	});
}

/**
 * Upload a custom poster, backdrop or logo image for a metadata item.
 */
export async function uploadImage(
	metadataId: string,
	type: CatalogImageType,
	file: File,
	context?: AdminAuditContext,
): Promise<{ success: true }> {
	return await runSafely(metadataLog, "uploadImage", async () => {
		const uploaded = await imageUploadService.upload(file, { ownerType: "metadata", ownerId: metadataId, variant: type });
		await imageProcessingService.replaceMetadataImageWithUpload(metadataId, type, uploaded);
		invalidateResponseCaches();

		recordAuditSafe(
			{
				action: "update",
				resourceType: "metadata_image_upload",
				resourceId: metadataId,
				after: { type, fileName: file.name, fileSize: file.size },
				context,
			},
			metadataLog.logger,
		);

		return { success: true as const };
	});
}

/** Force-refreshes the artwork of the listed titles one after another; each id reports its own outcome. */
export async function refreshImagesMany(metadataIds: string[], signal?: AbortSignal) {
	return await runSafely(
		metadataLog,
		"refreshImagesMany",
		async () =>
			await runBulkItems(
				metadataIds,
				(metadataId) => refreshImages(metadataId, { force: true }, signal),
				"metadata.refresh_images_failed",
				signal,
			),
	);
}

export async function refreshImages(
	metadataId: string,
	options: { force?: boolean } = {},
	signal?: AbortSignal,
): Promise<{ success: boolean }> {
	// Direct artwork refreshes share the title's lease with full refreshes:
	// they trail a running refresh (and vice versa) instead of interleaving.
	return await metadataRefreshCoordinator.request(
		metadataId,
		"images",
		async () => await runRefreshImages(metadataId, options, signal),
		"images",
	);
}

async function runRefreshImages(metadataId: string, options: { force?: boolean }, signal?: AbortSignal): Promise<{ success: boolean }> {
	return await runSafely(metadataLog, "refreshImages", async () => {
		throwIfAborted(signal);
		const metadata = await metadataRepository.findProviderDetails(metadataId);
		assertFound(metadata, "Metadata", metadataId);

		const providersByName = toMap(metadata.providers, (p) => p.name);
		const primaryProvider =
			(metadata.primaryProviderId ? providersByName.get(metadata.primaryProviderId) : undefined) ?? metadata.providers[0];
		if (!primaryProvider) {
			throw new DomainError("not_found", "Metadata provider not found for title", {
				code: "metadata.provider_not_found",
				params: { metadataId },
			});
		}

		const language = await resolveMetadataLanguage(metadataId);
		const providerMetadata = await providerService.fetchDetailsByProvider(primaryProvider.name, metadata.type, primaryProvider.externalId, {
			language,
		});
		if (!providerMetadata) {
			throw new DomainError("not_found", "Could not fetch details from provider", {
				code: "metadata.provider_details_not_found",
				params: { providerId: primaryProvider.name, externalId: primaryProvider.externalId },
			});
		}

		const isForce = options.force ?? true;

		const imagesToProcess: Array<{ type: CatalogImageType; url?: string }> = [];
		if (providerMetadata.posterPath) imagesToProcess.push({ type: "poster", url: providerMetadata.posterPath });

		if (providerMetadata.backdropPath) imagesToProcess.push({ type: "backdrop", url: providerMetadata.backdropPath });

		if (providerMetadata.logoPath) imagesToProcess.push({ type: "logo", url: providerMetadata.logoPath });

		// The title batch and the season/episode sync write disjoint owners (the
		// title's own slots vs season/episode rows and images), so they run
		// together instead of the season downloads idling behind the title
		// encodes. Both settle before any failure is reported.
		const imagePhases: Array<Promise<unknown>> = [];
		if (imagesToProcess.length > 0) {
			imagePhases.push(imageProcessingService.processMetadata(metadataId, imagesToProcess, isForce, signal));
		}
		if (metadata.type === "tv_show") {
			imagePhases.push(syncSeasonEpisodeImages({ metadataId, metadata, providerMetadata, isForce, signal, language }));
		}
		await settleImagePhases(imagePhases);

		invalidateResponseCaches();
		pluginEventBus.publish("metadata.saved", { metadataId });

		return { success: true };
	});
}

/** Waits for every phase, then rethrows: one failure as-is, two as one aggregate. */
async function settleImagePhases(phases: Array<Promise<unknown>>): Promise<void> {
	const settled = await Promise.allSettled(phases);
	const failures: unknown[] = [];
	for (const result of settled) {
		if (result.status === "rejected") failures.push(result.reason);
	}
	if (failures.length === 1) throw failures[0];
	if (failures.length === 2) {
		const [first, second] = failures;
		// One shared cancellation reported by both phases is a single
		// failure, not two; preserve its identity instead of wrapping it.
		if (first === second || (first instanceof CancellationError && second instanceof CancellationError)) throw first;
		throw new AggregateError(failures, "Title artwork refresh and season/episode artwork refresh both failed");
	}
}

async function syncSeasonEpisodeImages({
	metadataId,
	metadata,
	providerMetadata,
	isForce,
	signal,
	language,
}: {
	metadataId: string;
	metadata: { providers?: Array<{ name: string; externalId: string }> | undefined; type: string };
	providerMetadata: ProviderMetadataResult;
	isForce: boolean;
	signal: AbortSignal | undefined;
	language: string | undefined;
}): Promise<void> {
	throwIfAborted(signal);
	const providerLinks = mapProviderLinks(metadata.providers ?? []);
	const seasonImages = await syncSeasonsAndEpisodes(metadataId, providerMetadata.seasons, seasonEpisodesFetcher(providerLinks, language));

	// One policy resolution for the whole sync (every task carries this
	// metadataId): a snapshot taken before the tasks start, so a library
	// policy change mid-sync applies to the next sync, not the next episode.
	// Tasks run concurrently, so per-episode resolution could not order such
	// a change deterministically anyway. No tasks: no resolution.
	let artworkPolicy: Awaited<ReturnType<typeof imageProcessingService.resolveArtworkPolicyForMetadata>> | undefined;
	if (seasonImages.some((img) => img.urls)) {
		artworkPolicy = await imageProcessingService.resolveArtworkPolicyForMetadata(metadataId);
	}

	// Thunks: image tasks must not start until mapConcurrent schedules them,
	// otherwise the IO concurrency limit would have no effect.
	const imageTasks: Array<() => Promise<void>> = [];
	for (const img of seasonImages) {
		if (img.kind === "season" && img.urls) {
			imageTasks.push(async () => {
				throwIfAborted(signal);
				await imageProcessingService.processSeason(
					{
						metadataId: img.metadataId,
						seasonId: img.seasonId,
						imagesUrl: img.urls,
						force: isForce,
						artworkPolicy,
						owner: img.owner,
					},
					signal,
				);
			});
		} else if (img.kind === "episode" && img.urls) {
			imageTasks.push(async () => {
				throwIfAborted(signal);
				await imageProcessingService.processEpisode(
					{
						metadataId: img.metadataId,
						episodeId: img.episodeId,
						imagesUrl: img.urls,
						force: isForce,
						artworkPolicy,
						owner: img.owner,
					},
					signal,
				);
			});
		}
	}

	// IO cap, not the sharp cap: each task downloads before it encodes, and the
	// sharp semaphore inside sharp.actions bounds the encodes on its own.
	await mapConcurrent(imageTasks, systemResourcesService.getIoConcurrency(), async (task) => await task(), signal);
}
