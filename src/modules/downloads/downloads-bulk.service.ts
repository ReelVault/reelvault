import type { BulkItemResult, BulkResult, Permission } from "@reelvault/sdk/common";

import { systemResourcesService } from "@/config/system-resources.service";
import type { DownloadRow } from "@/repositories/downloads/downloads.repository";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { bulkErrorCodeOf, DomainError } from "@/utils/errors/domain.errors";

const MAX_BULK_DOWNLOADS = 50;

/** The per-job handlers the bulk action reuses, so a batch obeys the same ownership and state rules as a single job. */
export interface DownloadBulkTargets {
	cancelForProfile(jobId: string, profileId: string): Promise<{ success: true }>;
	deleteForProfile(jobId: string, profileId: string): Promise<{ success: true }>;
	ownedDownloadForProfile(jobId: string, profileId: string): Promise<DownloadRow>;
	retryForRow(row: DownloadRow, permissions?: readonly Permission[]): Promise<unknown>;
}

/**
 * Applies one action to at most 50 owned jobs at the IO concurrency bound. Each id reports its own outcome in input
 * order, so a completed job among cancellations never rolls back the jobs that succeeded before it.
 */
export async function runBulkDownloadAction(
	profileId: string,
	body: { action: "cancel" | "retry" | "delete"; jobIds: string[] },
	targets: DownloadBulkTargets,
	assertAccess: (mediaFileId: string) => Promise<void>,
	permissions?: readonly Permission[],
): Promise<BulkResult> {
	const action = body.action;
	if (body.jobIds.length > MAX_BULK_DOWNLOADS) {
		throw new DomainError("validation", "Too many downloads in one bulk request", {
			code: "downloads.bulk_too_many",
			params: { limit: MAX_BULK_DOWNLOADS },
		});
	}

	const results = await mapConcurrent(
		[...new Set(body.jobIds)],
		systemResourcesService.getIoConcurrency(),
		async (jobId): Promise<BulkItemResult> => {
			try {
				if (action === "cancel") await targets.cancelForProfile(jobId, profileId);
				else if (action === "delete") await targets.deleteForProfile(jobId, profileId);
				else {
					// awaits: sequential — the owned row is found before access is checked and a new download queued
					const row = await targets.ownedDownloadForProfile(jobId, profileId);
					await assertAccess(row.mediaFileId);
					await targets.retryForRow(row, permissions);
				}

				return { id: jobId, status: "ok" };
			} catch (error) {
				return { id: jobId, status: "error", code: bulkErrorCodeOf(error, "downloads.bulk_failed") };
			}
		},
	);

	const failed = results.filter((result) => result.status === "error").length;

	return { dryRun: false, summary: { ok: results.length - failed, failed, skipped: 0 }, results };
}
