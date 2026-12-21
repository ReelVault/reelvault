import type { TaskTrigger } from "@reelvault/sdk/common";

import { DAY, MINUTE } from "@/config/server/server.constants";
import { adminFailureNotificationService } from "@/services/admin/dashboard/admin-failure-notification.service";

import { databaseBackupService } from "./database-backup.service";

/** The shortest finite period the schedule can fire at; a startup-only schedule has no period to be late against. */
function schedulePeriodMs(triggers: readonly TaskTrigger[]): number | null {
	let shortest = Number.POSITIVE_INFINITY;
	for (const trigger of triggers) {
		switch (trigger.type) {
			case "interval":
				if (trigger.intervalMinutes && trigger.intervalMinutes > 0) {
					shortest = Math.min(shortest, trigger.intervalMinutes * MINUTE);
				}
				break;
			case "daily":
				shortest = Math.min(shortest, DAY);
				break;
			case "weekly":
				shortest = Math.min(shortest, 7 * DAY);
				break;
			case "startup":
				break;
			default:
				break;
		}
	}

	return Number.isFinite(shortest) ? shortest : null;
}

/**
 * The last verified backup discovered while the latest run had not succeeded,
 * keyed by that run's start. A new run overwrites the heartbeat, which drops
 * the entry; a backup copied in from outside is then picked up at the next run
 * instead of within a minute.
 */
let discoveredLastSuccess: { lastRunAt: string; lastSuccessAt: string | null } | null = null;

/**
 * Runs on scheduler ticks. A backup that has not been verified within twice its
 * schedule is stale; without any verified backup the first attempted run is the
 * anchor, so a fresh server never reports a stale backup before it has tried one.
 */
async function checkStale(now: Date, triggers: readonly TaskTrigger[]): Promise<void> {
	const scheduleMs = schedulePeriodMs(triggers);
	if (scheduleMs === null) return;

	const heartbeat = databaseBackupService.getHeartbeat();
	if (heartbeat.lastRunAt === null) return;
	const lastRunAt = heartbeat.lastRunAt;

	let lastSuccessAt = heartbeat.lastSuccessAt;
	if (lastSuccessAt === null) {
		if (discoveredLastSuccess?.lastRunAt === lastRunAt) {
			lastSuccessAt = discoveredLastSuccess.lastSuccessAt;
		} else {
			const backups = await databaseBackupService.listBackups();
			lastSuccessAt = backups.find((backup) => backup.manifestStatus === "valid")?.createdAt ?? null;
			discoveredLastSuccess = { lastRunAt, lastSuccessAt };
		}
	}

	const successMs = lastSuccessAt === null ? Number.NaN : Date.parse(lastSuccessAt);
	const anchorMs = Number.isFinite(successMs) ? successMs : Date.parse(heartbeat.lastRunAt);
	const thresholdMs = 2 * scheduleMs;
	if (!Number.isFinite(anchorMs) || now.getTime() - anchorMs <= thresholdMs) return;

	adminFailureNotificationService.notifyBackupStale({
		lastSuccessAt,
		ageMs: Number.isFinite(successMs) ? Math.max(0, now.getTime() - successMs) : null,
		thresholdMs,
	});
}

export const backupAlertService = { checkStale };
