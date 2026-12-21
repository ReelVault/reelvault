import { serverConfig } from "@/config/server/server.config";
import { collectKeysetPages } from "@/integrations/drizzle-orm/query/keyset/keyset-pages.utils";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { deleteWithArtifacts } from "@/services/artifacts/delete-with-artifacts.operation";
import { runBulkItems } from "@/services/catalog/catalog.utils";
import { metadataLog } from "@/services/catalog/metadata/metadata.logger";
import { assertNoActiveStreamsForMediaFileIds } from "@/services/playback/sessions/active-streams.guard";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { createLoopYielder } from "@/utils/async/event-loop.utils";
import { assertFound } from "@/utils/errors/domain.errors";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { invalidateReadCaches } from "./read-caches.utils";

/** Ids kept in the `metadata_orphans` audit payload (the full set is unbounded). */
const MAX_ORPHAN_AUDIT_IDS = 50;

/** Work between hand-backs across purge pages (the retention prune's slice); a page's deletes dwarf the 1 ms timer wait. */
const ORPHAN_PURGE_SLICE_MS = 2;

/**
 * Removes the listed titles one after another; each id reports its own outcome. A title whose files a stream is playing is
 * held back unless `force` is set, because its files lose their title while playing.
 */
export async function deleteMany(metadataIds: string[], options: { force?: boolean | undefined } = {}, context?: AdminAuditContext) {
	return await runSafely(metadataLog, "deleteMany", async () => {
		const ids = [...new Set(metadataIds)];
		await assertNoStreamsOnTitles(ids, options.force, "Delete is blocked while streams are playing these titles");

		return await runBulkItems(ids, (id) => removeTitle(id, context), "metadata.delete_failed");
	});
}

export async function deleteOne(
	metadataId: string,
	context?: AdminAuditContext,
	options: { force?: boolean | undefined } = {},
): Promise<{ success: boolean }> {
	return await runSafely(metadataLog, "delete", async () => {
		await assertNoStreamsOnTitles([metadataId], options.force, "Delete is blocked while a stream is playing this title");

		return await removeTitle(metadataId, context);
	});
}

/** Deleting a title ends its streams, so it is held back while any of its files plays, unless forced. */
async function assertNoStreamsOnTitles(metadataIds: string[], force: boolean | undefined, message: string): Promise<void> {
	const linkedFileIds = new Set(await mediaRepository.findIdsByMetadataIds(metadataIds));
	assertNoActiveStreamsForMediaFileIds(linkedFileIds, { force, message, code: "metadata.delete_blocked_active_streams" });
}

async function removeTitle(metadataId: string, context?: AdminAuditContext): Promise<{ success: boolean }> {
	const metadata = await metadataRepository.findByIdForRead(metadataId);
	assertFound(metadata, "Metadata", metadataId);

	const cleanup = await metadataRepository.deleteAndGetCleanup(metadataId);
	await deleteWithArtifacts({
		cleanup,
		resourceType: "metadata",
		resourceId: metadataId,
		before: metadata,
		invalidate: invalidateReadCaches,
		context,
		logger: metadataLog.logger,
	});

	return { success: true };
}

/** Callbacks and bounds supplied by the queued worker that owns a purge sweep. */
export interface DeleteOrphansOptions {
	pageSize?: number | undefined;
	signal?: AbortSignal | undefined;
	onProgress?: ((processed: number, total: number) => Promise<void> | void) | undefined;
}

/**
 * Deletes every orphan title in bounded keyset pages. One background job owns the
 * whole sweep: each page commits on its own, so a failed page can be retried without
 * reprocessing the pages that already succeeded.
 */
export async function deleteOrphans(context?: AdminAuditContext, options: DeleteOrphansOptions = {}): Promise<{ count: number }> {
	return await runSafely(metadataLog, "deleteOrphans", async () => {
		const pageSize = options.pageSize ?? serverConfig.database.queryChunkSize;
		let total = 0;
		if (options.onProgress) total = await metadataRepository.countOrphans();
		// Keep only a bounded sample in the audit payload (the full id list bloated
		// the audit row forever).
		const sample: string[] = [];
		const yieldLoop = createLoopYielder(ORPHAN_PURGE_SLICE_MS);
		let deleted = 0;
		let processed = 0;
		const seen = await collectKeysetPages({
			pageSize,
			// A cancel request stops before the next read, never halfway through a page.
			beforePage: () => throwIfAborted(options.signal),
			// Keyset by id: pages fetched after a delete cannot re-fetch the same
			// rows, and a row that stopped being an orphan (a media file attached
			// concurrently) is simply skipped instead of aborting the purge.
			fetchPage: (cursor) => metadataRepository.findOrphanIds(pageSize, cursor),
			onPage: async (orphanIds) => {
				deleted += await metadataRepository.deleteOrphansByIds(orphanIds);
				processed += orphanIds.length;
				if (sample.length < MAX_ORPHAN_AUDIT_IDS) {
					sample.push(...orphanIds.slice(0, MAX_ORPHAN_AUDIT_IDS - sample.length));
				}
				if (options.onProgress) await options.onProgress(processed, total);
			},
			betweenPages: () => yieldLoop(),
		});

		if (deleted > 0) invalidateReadCaches();

		recordAuditSafe(
			{
				action: "delete",
				resourceType: "metadata_orphans",
				after: { count: deleted, deletedIds: sample, truncated: seen > sample.length },
				context,
			},
			metadataLog.logger,
		);

		return { count: deleted };
	});
}
