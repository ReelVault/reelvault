import { sleep } from "bun";

import { collectKeysetPages } from "@/integrations/drizzle-orm/query/keyset/keyset-pages.utils";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { trimAndFilter, unique } from "@/utils/array/array.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { enqueueWithOperation } from "@/workers/core/worker-operation.service";
import {
	enqueueManyMetadataRefresh,
	enqueueMetadataRefresh,
	refreshMetadataTask,
} from "@/workers/definitions/metadata/metadata-refresh.worker";
import { batchChunks } from "@/workers/utils/batch-chunker.utils";
import { enqueueDeduped } from "@/workers/utils/enqueue-deduped.utils";

import { metadataRefreshCoordinator } from "./metadata-refresh.coordinator";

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

interface StoredRefreshItem {
	operationId: string | null;
	dedupeKey: string | null;
	referenceId: string | null;
}

/** A bulk item that deduped onto an active job: prime the coordinator so the active run (or a trailing rerun) still covers this request's scope. */
function primeDedupedBulkRefresh(stored: readonly StoredRefreshItem[], operationId: string, trigger?: "bulk"): void {
	for (const item of stored) {
		if (item.operationId === operationId) continue;

		const metadataId = item.dedupeKey ?? item.referenceId;
		if (!metadataId) continue;

		metadataRefreshCoordinator.prime(metadataId, "all", (scope) => refreshMetadataTask({ metadataId, scope, trigger }), "refresh");
	}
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
				enqueue: (operationId, intakeOptions) => enqueueMetadataRefresh({ metadataId, scope: input.scope }, { operationId }, intakeOptions),
				// A dedupe hit used to drop this request's scope with the enqueue.
				// Priming the coordinator keeps it: the queued job's run unions
				// the primed scope, or the primed batch trails a running job.
				onDeduped: () => {
					metadataRefreshCoordinator.prime(
						metadataId,
						input.scope ?? "all",
						(scope) => refreshMetadataTask({ metadataId, scope }),
						"refresh",
					);
				},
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
			async (opId, intakeOptions) => {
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
							intakeOptions,
						);
						if (stored.some((item) => item.operationId === opId)) attachment.attached = true;

						primeDedupedBulkRefresh(stored, opId, "bulk");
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
			async (opId, intakeOptions) => {
				let enqueued = 0;
				let attached = false;
				for (const { items: page } of batchChunks(ids, METADATA_REFRESH_ENQUEUE_PAGE_SIZE)) {
					const stored = await enqueueManyMetadataRefresh(
						page.map((metadataId) => ({ metadataId })),
						{ operationId: opId },
						intakeOptions,
					);
					attached ||= stored.some((item) => item.operationId === opId);
					primeDedupedBulkRefresh(stored, opId);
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
