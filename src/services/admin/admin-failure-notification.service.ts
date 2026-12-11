import { systemSettingsStore } from "@/config/system-settings.store";
import type { WorkerFailureDetails } from "@/repositories/workers/worker-jobs/shared.types";
import { notificationsService } from "@/services/notifications/notifications.service";
import { detachCatching } from "@/utils/async/promise.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { createLogger } from "@/utils/logging/logger.utils";

/**
 * Failures an administrator must not miss:
 * - a worker job that exhausted its retries,
 * - a failed update install or rollback,
 * - a resource alert (disk/memory pressure),
 * - a backup that fails verification or has gone stale.
 *
 * The dashboard receives these live, but only while an admin socket is open;
 * these notifications persist so the failure survives a missed window.
 */
/** Backups are checked on scheduler ticks, so their alerts share one stable key per condition. */
const BACKUP_STALE_DEDUP_KEY = "backup:stale";
export type BackupVerificationFailure = "quick_check" | "manifest";

function backupVerificationDedupKey(failure: BackupVerificationFailure): string {
	return `backup:verification:${failure}`;
}

class AdminFailureNotificationService {
	readonly serviceName = "AdminFailureNotificationService";
	readonly logger = createLogger("AdminFailureNotificationService");

	/** Bounded dedup: one notification per distinct failure inside the window. */
	private readonly recentFailures = new MemoryCache<boolean>({
		expiresAt: () => Date.now() + systemSettingsStore.get("notifications.adminFailureDedupMs"),
		sweepIntervalMs: 60_000,
		maxSize: 50,
		name: "adminFailures",
	});

	/** One notice per job and stable error code; the diagnostic text stays in the job row, never here. */
	notifyWorkerFailed(details: WorkerFailureDetails): void {
		this.dispatch({
			dedupKey: `worker:${details.jobType}:${details.jobId}:${details.code}`,
			type: "worker_failed",
			titleKey: "notification.worker_failed",
			data: { workerId: details.jobType, ...details },
			link: "/admin/workers",
		});
	}

	notifyUpdateFailed(component: string, version: string | null): void {
		this.dispatch({
			dedupKey: `update:${component}:${version ?? ""}`,
			type: "update_failed",
			titleKey: "notification.update_failed",
			data: { component, version },
			link: "/admin/updates",
		});
	}

	/** `code` is already a frontend-translatable key (e.g. `system.disk_low`). */
	notifyResourceAlert(code: string, params: Record<string, unknown>): void {
		this.dispatch({
			dedupKey: `resource:${code}`,
			type: "resource_alert",
			titleKey: code,
			data: params,
			link: "/admin/dashboard",
		});
	}

	/** Failed verification fires on every retry; the dedup key holds it to one alert per failure type and window. */
	notifyBackupVerificationFailed(failure: BackupVerificationFailure, reason: string, fileName: string): void {
		this.dispatch({
			dedupKey: backupVerificationDedupKey(failure),
			type: "backup_verification_failed",
			titleKey: "notification.backup_verification_failed",
			data: { code: "backup.verification_failed", failure, reason, fileName },
			link: "/admin/dashboard",
		});
	}

	/** `lastSuccessAt` is null when no verified backup has ever been recorded. */
	notifyBackupStale(input: { lastSuccessAt: string | null; ageMs: number | null; thresholdMs: number }): void {
		this.dispatch({
			dedupKey: BACKUP_STALE_DEDUP_KEY,
			type: "backup_stale",
			titleKey: "notification.backup_stale",
			data: { code: "backup.stale", ...input },
			link: "/admin/dashboard",
		});
	}

	/** A verified backup ends the current alert window; the next failure must be reported again. */
	clearBackupAlerts(): void {
		for (const key of this.recentFailures.keys()) {
			if (key.startsWith("backup:")) this.recentFailures.delete(key);
		}
	}

	private dispatch(entry: { dedupKey: string; type: string; titleKey: string; data: Record<string, unknown>; link: string }): void {
		if (this.recentFailures.get(entry.dedupKey)) return;
		this.recentFailures.set(entry.dedupKey, true);

		// Retries and alerts fire from worker/pool internals — never block them on the DB write.
		detachCatching(
			(async () => {
				const recipients = await notificationsService.createForAdministrators(
					{
						type: entry.type,
						title: entry.titleKey,
						data: entry.data,
						link: entry.link,
					},
					{ skipOwnershipCheck: true },
				);

				this.logger.info("Notified administrators about a failure", {
					type: entry.type,
					dedupKey: entry.dedupKey,
					recipients,
				});
			})(),
			(error) => this.logger.warn("Could not notify administrators about a failure", { type: entry.type, error }),
		);
	}
}

export const adminFailureNotificationService = new AdminFailureNotificationService();
