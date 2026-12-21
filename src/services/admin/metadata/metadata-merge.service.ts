import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { sidecarSyncService } from "@/modules/metadata-sidecars/sidecar-sync.service";
import { refreshCastOrder } from "@/repositories/catalog/metadata/cast-order.writer";
import { refreshMediaSummaries } from "@/repositories/catalog/metadata/media-summaries.writer";
import {
	deleteEpisodeRows,
	deleteMetadataRows,
	deleteMovieRows,
	deleteSeasonRows,
	insertCollectionRows,
	insertExternalIdRows,
	insertProviderLinkRows,
	insertProviderRatingRows,
	moveProfileLinks,
	updateEpisodeSeasonIds,
	updateMediaFiles,
	updateMediaFilesByEpisodeIds,
	updateSeasonMetadataIds,
} from "@/repositories/catalog/metadata/metadata-merge-split.repository";
import { copyStreamPrefsToTarget, movePlaylistItems } from "@/repositories/catalog/metadata/metadata-merge.repository";
import { refreshRatingValue } from "@/repositories/catalog/metadata/rating-value.writer";
import { moviesRepository } from "@/repositories/catalog/movies.repository";
import { transferContinueWatchingPins } from "@/repositories/users/profiles/continue-watching-pins.writer";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { adminLog } from "@/services/admin/admin.logger";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { invalidateReadCaches } from "@/services/catalog/metadata/records/read-caches.utils";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { buildMergePlan, mergeSummary } from "./metadata-merge.builder";
import type { MergePlan, MetadataMergeInput, MetadataMergePreview, MetadataMergeResult, SourcePlan } from "./metadata-merge.types";

async function applySourcePlan(targetId: string, source: SourcePlan, tx: DatabaseTransaction): Promise<string[]> {
	let movieId: string | undefined;
	if (!source.tv) {
		movieId = (await moviesRepository.findOrCreateByMetadataId({ metadataId: targetId, tx }))?.id;
	}
	if (source.tv) {
		for (const repoint of source.tv.repoints)
			await updateMediaFilesByEpisodeIds(repoint.sourceEpisodeIds, repoint.targetEpisodeId, targetId, tx);
		for (const [seasonId, episodeIds] of source.tv.movesByTargetSeason) await updateEpisodeSeasonIds(episodeIds, seasonId, tx);
		await updateSeasonMetadataIds(source.tv.transferSeasonIds, targetId, tx);
		await deleteEpisodeRows(source.tv.deleteEpisodeIds, tx);
		await deleteSeasonRows(source.tv.deleteSeasonIds, tx);
	}
	const values: { metadataId: string; movieId?: string | null } = { metadataId: targetId };
	if (!source.tv) values.movieId = movieId ?? null;
	await updateMediaFiles(source.mediaFileIds, values, tx);
	if (!source.tv && source.movieId) await deleteMovieRows([source.movieId], tx);
	await insertExternalIdRows(
		source.externalIds.map((row) => ({ ...row, metadataId: targetId })),
		tx,
	);
	await insertProviderLinkRows(
		source.providerLinks.map((row) => ({ metadataId: targetId, providerId: row.providerId })),
		tx,
	);
	await insertProviderRatingRows(
		source.providerRatings.map((row) => ({ ...row, metadataId: targetId })),
		tx,
	);
	await insertCollectionRows(
		source.collections.map((row) => ({ ...row, metadataId: targetId })),
		tx,
	);
	// Per-title language choices describe the title and follow it; the target's
	// choice wins where both titles store one for the same profile.
	await copyStreamPrefsToTarget(targetId, source.sourceId, tx);
	await movePlaylistItems({
		sourceId: source.sourceId,
		targetId,
		duplicatePlaylistIds: source.playlistItemDuplicates,
		transferPlaylistIds: source.playlistItems.map((row) => row.playlistId),
		tx,
	});
	await moveProfileLinks({
		table: schema.userRatings,
		sourceId: source.sourceId,
		targetId,
		duplicateProfileIds: source.userRatingDuplicates,
		transferProfileIds: source.userRatings.map((row) => row.profileId),
		tx,
	});
	// Pins of every merged source leave their profile (the target already pinned keeps its
	// place); a pin held only on the source moves onto the surviving title.
	const affectedProfileIds = await transferContinueWatchingPins({
		sourceId: source.sourceId,
		targetId,
		moveProfileIds: source.continueWatchingPins.map((row) => row.profileId),
		tx,
	});
	await deleteMetadataRows([source.sourceId], tx);

	return affectedProfileIds;
}

async function applyPlan(plan: MergePlan): Promise<string[]> {
	return await databaseFactory.transaction(
		async (tx) => {
			const affectedProfileIds = new Set<string>();
			for (const source of plan.sourcePlans) {
				for (const profileId of await applySourcePlan(plan.targetId, source, tx)) affectedProfileIds.add(profileId);
			}
			await refreshMediaSummaries([plan.targetId], tx);
			await refreshCastOrder([plan.targetId], tx);
			await refreshRatingValue([plan.targetId], tx);

			return [...affectedProfileIds];
		},
		{ immediate: true },
	);
}

/** Read-only preview: the same plan the merge applies, without writing anything. */
export const previewMetadataMerge = (input: MetadataMergeInput): Promise<MetadataMergePreview> =>
	runSafely(adminLog, "previewMetadataMerge", async () => {
		const plan = await buildMergePlan(input);
		return {
			dryRun: true,
			targetId: plan.targetId,
			targetTitle: plan.targetTitle,
			sourceIds: plan.sourceIds,
			summary: mergeSummary(plan),
			counts: plan.counts,
			conflicts: plan.conflicts,
		};
	});

/** Applies the merge in one transaction, then audits the counts and invalidates reads. */
export const mergeMetadataTitles = (input: MetadataMergeInput, context?: AdminAuditContext): Promise<MetadataMergeResult> =>
	runSafely(adminLog, "mergeMetadataTitles", async () => {
		const plan = await buildMergePlan(input);
		const affectedProfileIds = await applyPlan(plan);
		for (const profileId of affectedProfileIds) profilePreferencesRepository.invalidateProfile(profileId);
		invalidateReadCaches();
		pluginEventBus.publish("metadata.saved", { metadataId: plan.targetId });
		sidecarSyncService.scheduleSync(plan.targetId);
		recordAuditSafe(
			{
				action: "update",
				resourceType: "metadata_merge",
				resourceId: plan.targetId,
				after: {
					targetId: plan.targetId,
					sourceIds: plan.sourceIds,
					summary: mergeSummary(plan),
					counts: plan.counts,
					conflicts: plan.conflicts,
				},
				context,
			},
			adminLog.logger,
		);

		return {
			applied: true,
			targetId: plan.targetId,
			sourceIds: plan.sourceIds,
			summary: mergeSummary(plan),
			counts: plan.counts,
			conflicts: plan.conflicts,
		};
	});
