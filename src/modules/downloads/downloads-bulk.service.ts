import type { BulkRefreshItem, Permission } from "@reelvault/sdk/common";
import { DomainError, errorCodeOf } from "@/utils/errors/domain.errors";

const MAX_BULK_DOWNLOADS = 50;

/** The per-job handlers the bulk action reuses, so a batch obeys the same ownership and state rules as a single job. */
export interface DownloadBulkTargets {
	cancelForProfile(jobId: string, profileId: string): Promise<{ success: true }>;
	deleteForProfile(jobId: string, profileId: string): Promise<{ success: true }>;
	mediaFileIdForProfile(jobId: string, profileId: string): Promise<string>;
	retryForProfile(jobId: string, profileId: string, permissions?: readonly Permission[]): Promise<unknown>;
}

/**
 * Applies one action to at most 50 owned jobs in a bounded loop. Each id reports its own outcome, so a completed job
 * among cancellations never rolls back the jobs that succeeded before it.
 */
export async function runBulkDownloadAction(
	profileId: string,
	body: { action: string; jobIds: string[] },
	targets: DownloadBulkTargets,
	assertAccess: (mediaFileId: string) => Promise<void>,
	permissions?: readonly Permission[],
): Promise<{ results: BulkRefreshItem[] }> {
	const action = body.action;
	if (action !== "cancel" && action !== "retry" && action !== "delete") {
		throw new DomainError("validation", "Unknown bulk download action", {
			code: "downloads.bulk_unknown_action",
			params: { action },
		});
	}
	if (body.jobIds.length > MAX_BULK_DOWNLOADS) {
		throw new DomainError("validation", "Too many downloads in one bulk request", {
			code: "downloads.bulk_too_many",
			params: { limit: MAX_BULK_DOWNLOADS },
		});
	}

	const results: BulkRefreshItem[] = [];
	for (const jobId of new Set(body.jobIds)) {
		try {
			if (action === "cancel") await targets.cancelForProfile(jobId, profileId);
			else if (action === "delete") await targets.deleteForProfile(jobId, profileId);
			else {
				// awaits: sequential — the owned file is found before access is checked and a new download queued
				const mediaFileId = await targets.mediaFileIdForProfile(jobId, profileId);
				await assertAccess(mediaFileId);
				await targets.retryForProfile(jobId, profileId, permissions);
			}
			results.push({ id: jobId, ok: true });
		} catch (error) {
			results.push({ id: jobId, ok: false, code: errorCodeOf(error, "downloads.bulk_failed") });
		}
	}

	return { results };
}
