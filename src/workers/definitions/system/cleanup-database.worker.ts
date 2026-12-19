import { serverConfig } from "@/config/server/server.config";
import { daysAgo, MINUTE, PUSH_DEVICE_STALE_DAYS } from "@/config/server/server.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { adminAuditRepository } from "@/repositories/admin/admin-audit.repository";
import { sessionsRepository } from "@/repositories/auth/sessions.repository";
import { verificationsRepository } from "@/repositories/auth/verifications.repository";
import { notificationsRepository } from "@/repositories/notifications/notifications.repository";
import { pushDevicesRepository } from "@/repositories/notifications/push-devices.repository";
import { interruptedPlaybackSessionRepository } from "@/repositories/playback/interrupted-playback-session.repository";
import { updateHistoryRepository } from "@/repositories/updates/update-history.repository";
import { watchedHistoryRepository } from "@/repositories/users/watched-history/watched-history.repository";
import { playbackEventsService } from "@/services/playback/events/playback-events.service";
import { workerOperationsService } from "@/workers/core/worker-operations.service";
import { defineMaintenanceWorker } from "@/workers/utils/maintenance-worker.utils";

/** Audit rows younger than this are never pruned, whatever the retention setting says. */
const MIN_AUDIT_RETENTION_DAYS = 30;
/** Security event rows (`auth.*`) are kept for 30 days regardless of the general audit retention setting. */
const SECURITY_EVENT_RETENTION_DAYS = 30;

export const cleanupDatabaseWorker = defineMaintenanceWorker({
	id: "clean-up-database",
	category: "database_optimization",
	timeoutMs: MINUTE,
	trigger: { id: "clean-db-daily", type: "daily", timeOfDay: "02:00" },
	run: async () => {
		// Better Auth only deletes an expired session when its token is presented
		// again; sessions abandoned by users would otherwise accumulate forever.
		const [deletedCount, expiredSessionsCount, prunedPlaybackEventsCount, prunedPushDevicesCount, prunedVerificationsCount] =
			await Promise.all([
				workerOperationsService.cleanupExpired(serverConfig.database.operationRetentionDays),
				sessionsRepository.deleteExpired(),
				// Playback events are opt-in analytics: 0 keeps every event.
				playbackEventsService.applyRetention(serverConfig.database.playbackEventsRetentionDays),
				// A device stays a push target only while its account has a live session and the phone registered recently.
				pushDevicesRepository.deleteStale({ seenBefore: daysAgo(PUSH_DEVICE_STALE_DAYS) }),
				// Abandoned two-factor challenges and trust cookies are never consumed again.
				verificationsRepository.deleteExpired(),
			]);

		// 0 keeps the full play history — pruning is opt-in via the retention setting.
		let prunedHistoryCount = 0;
		const historyRetentionDays = serverConfig.database.watchedHistoryRetentionDays;
		if (historyRetentionDays > 0) {
			const cutoff = daysAgo(historyRetentionDays);
			prunedHistoryCount = await watchedHistoryRepository.pruneOlderThan(cutoff);
			// Interrupted sessions follow the same retention as the rest of the play history.
			prunedHistoryCount += await interruptedPlaybackSessionRepository.pruneOlderThan(cutoff);
		}

		// Audit rows carry JSON snapshots and previously grew unbounded; default
		// retention is 180 days, 0 keeps everything.
		let prunedAuditCount = 0;
		const auditRetentionDays = serverConfig.database.auditRetentionDays;
		if (auditRetentionDays > 0) {
			// The log that records what administrators do cannot be emptied by an administrator shortening its retention.
			prunedAuditCount = await adminAuditRepository.pruneOlderThan(daysAgo(Math.max(auditRetentionDays, MIN_AUDIT_RETENTION_DAYS)));
		}
		const prunedSecurityEventsCount = await adminAuditRepository.pruneSecurityEventsOlderThan(daysAgo(SECURITY_EVENT_RETENTION_DAYS));

		// Both sweeps prune in bounded batches and yield between them; 0 keeps all rows.
		let prunedNotificationsCount = 0;
		const notificationRetentionDays = serverConfig.database.notificationRetentionDays;
		if (notificationRetentionDays > 0) {
			prunedNotificationsCount = await notificationsRepository.pruneOlderThan(daysAgo(notificationRetentionDays));
		}

		let prunedUpdateHistoryCount = 0;
		const updateHistoryRetentionDays = serverConfig.database.updateHistoryRetentionDays;
		if (updateHistoryRetentionDays > 0) {
			prunedUpdateHistoryCount = await updateHistoryRepository.pruneOlderThan(daysAgo(updateHistoryRetentionDays));
		}

		// Keep planner statistics fresh: stale stats made the paginated browse and
		// worker-claim queries pick a type index + TEMP B-TREE sort instead of the
		// composite indexes, degrading with catalog/backlog size. Both run table by
		// table with a yield in between so maintenance never freezes HTTP.
		// awaits: sequential — analyze and FTS optimize run one after another on the same database.
		// optimizeFts() reads the FTS segment counts first and skips the three merge
		// writes when every index already has a single merged segment.
		await databaseFactory.analyzeChunked();
		await databaseFactory.optimizeFts();

		return {
			deletedOperationsCount: deletedCount,
			expiredSessionsCount,
			prunedHistoryCount,
			prunedAuditCount,
			prunedSecurityEventsCount,
			prunedPlaybackEventsCount,
			prunedPushDevicesCount,
			prunedVerificationsCount,
			prunedNotificationsCount,
			prunedUpdateHistoryCount,
		};
	},
});
