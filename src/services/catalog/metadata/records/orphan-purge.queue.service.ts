import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { metadataLog } from "@/services/catalog/metadata/metadata.logger";
import { DomainError } from "@/utils/errors/domain.errors";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { enqueueWithOperation } from "@/workers/core/worker-operation.service";
import { enqueueMetadataOrphanPurge } from "@/workers/definitions/metadata/metadata-orphan-purge.worker";

/**
 * Queues the orphan purge as one tracked operation instead of holding the HTTP
 * request open for an unbounded sweep. The worker reports progress and honours
 * cancellation through the returned operation id.
 */
export async function queueMetadataOrphanPurge(context?: AdminAuditContext): Promise<{ operationId: string }> {
	return await runSafely(metadataLog, "queueDeleteOrphans", async () => {
		const { operationId } = await enqueueWithOperation(
			{ type: "metadata-orphans-purge", reference: { type: "metadata-orphans", id: "all" } },
			async (opId, intakeOptions) => {
				const job = await enqueueMetadataOrphanPurge(
					{ actorUserId: context?.actorUserId, requestId: context?.requestId },
					{ operationId: opId },
					intakeOptions,
				);
				// A concurrent request dedupes onto the running sweep; without this
				// guard the fresh operation would linger pending with zero jobs.
				if (job.operationId !== opId) {
					throw new DomainError("conflict", "An orphan purge is already in progress", {
						code: "admin.metadata.orphan_purge_in_progress",
					});
				}

				return job;
			},
		);

		return { operationId };
	});
}
