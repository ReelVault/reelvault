import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { createChildStableKey, createLocalMetadataStableKey } from "@/integrations/drizzle-orm/utils/stable-key.utils";
import { sidecarSyncService } from "@/modules/metadata-sidecars/sidecar-sync.service";
import { refreshMediaSummaries } from "@/repositories/catalog/metadata/media-summaries.writer";
import {
	insertCollectionRows,
	insertExternalIdRows,
	insertMetadataRows,
	insertMovieRows,
	insertProviderRatingRows,
	insertUserRatingRows,
	insertWatchlistRows,
	updateMediaFiles,
	updateSeasonMetadataIds,
} from "@/repositories/catalog/metadata/metadata-merge-split.repository";
import { refreshRatingValue } from "@/repositories/catalog/metadata/rating-value.writer";
import { adminLog } from "@/services/admin/admin.logger";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { invalidateReadCaches } from "@/services/catalog/metadata/records/read-caches.utils";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { buildSplitPlan, splitSummary } from "./metadata-split.builder";
import type { MetadataSplitGroup, MetadataSplitInput, MetadataSplitPreview, MetadataSplitResult, SplitPlan } from "./metadata-split.types";

async function applyGroup(plan: SplitPlan, group: MetadataSplitGroup, tx: DatabaseTransaction): Promise<void> {
	if (group.keepsOriginal) return;
	const id = plan.newMetadataIds.get(group.key);
	const title = plan.newTitles.get(group.key);
	if (!(id && title)) return;
	await insertMetadataRows(
		[
			{
				id,
				stableKey: createLocalMetadataStableKey({ title, type: plan.metadata.type, releaseDate: plan.metadata.releaseDate }),
				title,
				type: plan.metadata.type,
				releaseDate: plan.metadata.releaseDate,
				primaryProviderId: Object.keys(group.providerIds)[0] ?? null,
			},
		],
		tx,
	);
	if (plan.metadata.type === "movie") {
		await insertMovieRows(
			[
				{
					id: Bun.randomUUIDv7(),
					metadataId: id,
					stableKey: createChildStableKey({ namespace: "movie", parentNamespace: "metadata", parentId: id }),
				},
			],
			tx,
		);
	}
	await insertExternalIdRows(
		Object.entries(group.providerIds).map(([identifierType, identifier]) => ({ metadataId: id, identifierType, identifier })),
		tx,
	);
	await insertCollectionRows(
		plan.data.collections.map((row) => ({ ...row, metadataId: id })),
		tx,
	);
	await insertProviderRatingRows(
		plan.data.providerRatings.map((row) => ({ ...row, metadataId: id })),
		tx,
	);
	await insertWatchlistRows(
		plan.data.watchlist.map((row) => ({ ...row, metadataId: id })),
		tx,
	);
	await insertUserRatingRows(
		plan.data.userRatings.map((row) => ({ ...row, metadataId: id })),
		tx,
	);
	await updateMediaFiles(group.fileIds, { metadataId: id }, tx);
	await updateSeasonMetadataIds(plan.seasonsByGroup.get(group.key) ?? [], id, tx);
}

async function applyPlan(plan: SplitPlan): Promise<void> {
	await databaseFactory.transaction(
		async (tx) => {
			for (const group of plan.groups) await applyGroup(plan, group, tx);
			await refreshMediaSummaries([plan.metadata.id, ...plan.newMetadataIds.values()], tx);
			await refreshRatingValue([plan.metadata.id, ...plan.newMetadataIds.values()], tx);
		},
		{ immediate: true },
	);
}

/** Read-only preview of the split, including the proposed titles and provider links. */
export const previewMetadataSplit = (input: MetadataSplitInput): Promise<MetadataSplitPreview> =>
	runSafely(adminLog, "previewMetadataSplit", async () => {
		const plan = await buildSplitPlan(input);
		return {
			dryRun: true,
			metadataId: input.metadataId,
			mode: input.mode,
			summary: splitSummary(plan),
			counts: plan.counts,
			groups: plan.groups,
			conflicts: plan.conflicts,
		};
	});

/** Splits the title in one transaction and audits the new titles and counts. */
export const splitMetadataTitle = (input: MetadataSplitInput, context?: AdminAuditContext): Promise<MetadataSplitResult> =>
	runSafely(adminLog, "splitMetadataTitle", async () => {
		const plan = await buildSplitPlan(input);
		await applyPlan(plan);
		const newMetadataIds = [...plan.newMetadataIds.values()];
		invalidateReadCaches();
		for (const id of newMetadataIds) {
			pluginEventBus.publish("metadata.saved", { metadataId: id });
			sidecarSyncService.scheduleSync(id);
		}
		recordAuditSafe(
			{
				action: "create",
				resourceType: "metadata_split",
				resourceId: plan.metadata.id,
				after: {
					metadataId: plan.metadata.id,
					mode: input.mode,
					summary: splitSummary(plan),
					counts: plan.counts,
					newMetadataIds,
					groups: plan.groups,
					conflicts: plan.conflicts,
				},
				context,
			},
			adminLog.logger,
		);

		return {
			applied: true,
			metadataId: plan.metadata.id,
			mode: input.mode,
			summary: splitSummary(plan),
			counts: plan.counts,
			groups: plan.groups,
			newMetadataIds,
			conflicts: plan.conflicts,
		};
	});
