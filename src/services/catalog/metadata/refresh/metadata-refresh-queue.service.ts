import { sleep } from "bun";
import { collectKeysetPages } from "@/integrations/drizzle-orm/query/keyset/keyset-pages.utils";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { trimAndFilter, unique } from "@/utils/array/array.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { enqueueWithOperation } from "@/workers/core/worker-operation.service";
import { enqueueManyMetadataRefresh, enqueueMetadataRefresh } from "@/workers/definitions/metadata/metadata-refresh.worker";
import { batchChunks } from "@/workers/utils/batch-chunker.utils";
import { enqueueDeduped } from "@/workers/utils/enqueue-deduped.utils";

const logger = createLogger("MetadataRefreshQueueService");

/** Ids enqueued per transaction for the "refresh all" sweep. */
const METADATA_REFRESH_ENQUEUE_PAGE_SIZE = 500;

/** Upper bound for an explicit metadataIds batch — the admin filter subset. */
const METADATA_REFRESH_BATCH_LIMIT = 5000;

export interface MetadataRefreshQueueInput {
	metadataId?: string | undefined;
	metadataIds?: string[] | undefined;
	/** Single-title scope only; the batch and refresh-all paths always refresh in full. */
	scope?: "all" | "images" | undefined;
}

class MetadataRefreshQueueService {
	async queue(input: MetadataRefreshQueueInput, context: AdminAuditContext): Promise<{ operationId: string } | undefined> {
		if (input.metadataIds) {
			return await this.queueBatch(input.metadataIds, context);
		}

		if (input.metadataId) {
			const metadataId = input.metadataId;
			const enqueued = await enqueueDeduped({
				targets: [{ workerId: "metadata-refresh", dedupeKey: metadataId }],
				type: "metadata-refresh",
				reference: { type: "metadata", id: metadataId },
				label: "metadata refresh",
				enqueue: (operationId) => enqueueMetadataRefresh({ metadataId, scope: input.scope }, { operationId }),
			});
			recordAuditSafe(
				{
					action: "create",
					resourceType: "metadata_refresh",
					resourceId: metadataId,
					after: { metadataId, operationId: enqueued.operationId, status: "pending" },
					context,
				},
				logger,
			);

			return { operationId: enqueued.operationId };
		}

		// Keyset-page the catalog and enqueue one batch at a time: the previous
		// version loaded every id and inserted them in a single transaction, which
		// held the SQLite write lock and allocated hundreds of MB on large libraries.
		const { operationId, result: count } = await enqueueWithOperation(
			{ type: "metadata-refresh-all", reference: { type: "metadata-all", id: "all" } },
			async (opId) => {
				// A concurrent "refresh all" dedupes every item onto its operation;
				// without this flag the fresh operation would linger empty and the
				// client would poll an operation that never receives jobs. A boxed
				// flag keeps the assignment inside the page callback visible.
				const attachment = { attached: false };
				const enqueued = await collectKeysetPages({
					pageSize: METADATA_REFRESH_ENQUEUE_PAGE_SIZE,
					fetchPage: (cursor) => metadataRepository.findIdsPage(cursor, METADATA_REFRESH_ENQUEUE_PAGE_SIZE),
					onPage: async (rows) => {
						const stored = await enqueueManyMetadataRefresh(
							rows.map(({ id }) => ({ metadataId: id, trigger: "bulk" as const })),
							{ operationId: opId },
						);
						if (stored.some((item) => item.operationId === opId)) attachment.attached = true;
					},
					betweenPages: () => sleep(0),
				});

				if (enqueued === 0) {
					throw new DomainError("validation", "No metadata to refresh", { code: "admin.metadata.refresh_empty" });
				}

				if (!attachment.attached) {
					throw new DomainError("conflict", "A metadata refresh is already in progress", {
						code: "admin.metadata.refresh_in_progress",
					});
				}

				return enqueued;
			},
		);

		recordAuditSafe(
			{
				action: "create",
				resourceType: "metadata_refresh_all",
				resourceId: "all",
				after: { count, operationId, status: "pending" },
				context,
			},
			logger,
		);

		return { operationId };
	}

	/** Explicit id subset (e.g. the missing-translation admin filter) — one operation, deduped ids, page-sized inserts. */
	private async queueBatch(metadataIds: string[], context: AdminAuditContext): Promise<{ operationId: string }> {
		const ids = unique(trimAndFilter(metadataIds));
		if (ids.length === 0) {
			throw new DomainError("validation", "No metadata ids to refresh", { code: "admin.metadata.refresh_empty" });
		}

		if (ids.length > METADATA_REFRESH_BATCH_LIMIT) {
			throw new DomainError("validation", `Too many metadata ids (max ${METADATA_REFRESH_BATCH_LIMIT})`, {
				code: "admin.metadata.refresh_batch_too_large",
			});
		}

		const { operationId } = await enqueueWithOperation(
			{ type: "metadata-refresh-all", reference: { type: "metadata-all", id: "batch" } },
			async (opId) => {
				let enqueued = 0;
				let attached = false;
				for (const { items: page } of batchChunks(ids, METADATA_REFRESH_ENQUEUE_PAGE_SIZE)) {
					const stored = await enqueueManyMetadataRefresh(
						page.map((metadataId) => ({ metadataId })),
						{ operationId: opId },
					);
					attached ||= stored.some((item) => item.operationId === opId);
					enqueued += page.length;
				}

				if (!attached) {
					throw new DomainError("conflict", "The requested metadata refresh is already in progress", {
						code: "admin.metadata.refresh_in_progress",
					});
				}

				return enqueued;
			},
		);

		recordAuditSafe(
			{
				action: "create",
				resourceType: "metadata_refresh_batch",
				resourceId: "batch",
				after: { count: ids.length, operationId, status: "pending" },
				context,
			},
			logger,
		);

		return { operationId };
	}
}

export const metadataRefreshQueueService = new MetadataRefreshQueueService();
