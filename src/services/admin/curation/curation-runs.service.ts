import type { OperationQueuedResponse } from "@reelvault/sdk/common";

import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { getLibraryForScan } from "@/services/libraries/crud.service";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import {
	createLibraryErrorsCheckDedupeKey,
	enqueueLibraryErrorsCheck,
	type LibraryErrorsCheckData,
} from "@/workers/definitions/libraries/library-errors-check.worker";
import { enqueueMediaFileAuditReport } from "@/workers/definitions/media/media-file-audit.worker";
import { enqueueDeduped } from "@/workers/utils/enqueue-deduped.utils";

import { curatorLog } from "./curator.logger";

/** Queues the metadata match audit over the whole catalog; suspect files become `audit` findings. */
export async function queueCurationAudit(context?: AdminAuditContext): Promise<OperationQueuedResponse> {
	return await runSafely(curatorLog, "queueAudit", async () => {
		const enqueued = await enqueueDeduped({
			targets: [{ workerId: "media-files-audit", dedupeKey: "media-files-audit:all" }],
			type: "media-files-audit",
			reference: { type: "media-files", id: "all" },
			label: "media file audit",
			enqueue: (operationId, intakeOptions) => enqueueMediaFileAuditReport({ operationId }, {}, intakeOptions),
			onDeduped: () => curatorLog.logger.info("Media audit is already running — the request was folded into the active sweep"),
		});

		recordAuditSafe(
			{ action: "create", resourceType: "media_file_audit", resourceId: "all", after: { operationId: enqueued.operationId }, context },
			curatorLog.logger,
		);

		return enqueued;
	});
}

/** Queues an FFmpeg decode check over the libraries' active paths; files with errors become `decode` findings. */
export async function queueCurationDecodeCheck(
	libraryIds: readonly string[],
	context?: AdminAuditContext,
): Promise<OperationQueuedResponse> {
	return await runSafely(curatorLog, "queueDecodeCheck", async () => {
		const ids = [...new Set(libraryIds)];
		const libraries = await Promise.all(ids.map((libraryId) => getLibraryForScan(libraryId, { fields: "id,paths.path,paths.isActive" })));
		const data: LibraryErrorsCheckData = {
			libraries: libraries.map((library) => ({
				libraryId: library.id,
				paths: library.paths.filter((path) => path.isActive).map((path) => path.path),
			})),
		};
		const dedupeKey = createLibraryErrorsCheckDedupeKey(ids);
		const enqueued = await enqueueDeduped({
			targets: [{ workerId: "library-errors-check", dedupeKey }],
			type: "library-errors-check",
			reference: { type: "library-errors", id: dedupeKey },
			label: "library error check",
			enqueue: (operationId, intakeOptions) => enqueueLibraryErrorsCheck(data, { operationId }, intakeOptions),
			onDeduped: () => curatorLog.logger.info("Decode check is already running — the request was folded into it", { dedupeKey }),
		});

		recordAuditSafe(
			{
				action: "create",
				resourceType: "library_errors_check",
				resourceId: enqueued.operationId,
				after: { operationId: enqueued.operationId, libraryIds: ids },
				context,
			},
			curatorLog.logger,
		);

		return enqueued;
	});
}
