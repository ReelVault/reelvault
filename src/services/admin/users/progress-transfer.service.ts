import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import {
	deleteHistoryRows,
	deleteProgressRows,
	findHistoryRows,
	findProgressRows,
	findSeries,
	findSeriesMediaFileIds,
	insertHistoryRows,
	insertProgressRows,
	type NewHistoryRow,
	type NewProgressRow,
	updateHistoryRows,
	updateProgressRows,
} from "@/repositories/playback/series-progress-transfer.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { adminLog } from "@/services/admin/admin.logger";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { DomainError } from "@/utils/errors/domain.errors";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

export interface SeriesProgressTransferInput {
	userId: string;
	sourceProfileId: string;
	targetProfileId: string;
	metadataId: string;
	mode: "copy" | "move";
}

export interface SeriesProgressTransferCounts {
	progressCopied: number;
	progressUpdated: number;
	progressSkipped: number;
	historyCopied: number;
	historyUpdated: number;
	historySkipped: number;
	sourceProgressDeleted: number;
	sourceHistoryDeleted: number;
}

export interface SeriesProgressTransferPreview {
	sourceProfileId: string;
	targetProfileId: string;
	metadataId: string;
	mode: "copy" | "move";
	collisionRule: "newest_watched_at_wins";
	dryRun: true;
	counts: SeriesProgressTransferCounts;
}

export interface SeriesProgressTransferResult {
	sourceProfileId: string;
	targetProfileId: string;
	metadataId: string;
	mode: "copy" | "move";
	collisionRule: "newest_watched_at_wins";
	applied: true;
	counts: SeriesProgressTransferCounts;
}

interface TransferPlan extends SeriesProgressTransferCounts {
	progressInserts: NewProgressRow[];
	progressUpdates: Array<{ id: string; values: NewProgressRow }>;
	historyInserts: NewHistoryRow[];
	historyUpdates: Array<{ id: string; values: NewHistoryRow }>;
	sourceProgressIds: string[];
	sourceHistoryIds: string[];
}

const EMPTY_COUNTS: SeriesProgressTransferCounts = {
	progressCopied: 0,
	progressUpdated: 0,
	progressSkipped: 0,
	historyCopied: 0,
	historyUpdated: 0,
	historySkipped: 0,
	sourceProgressDeleted: 0,
	sourceHistoryDeleted: 0,
};

function assertValidInput(input: SeriesProgressTransferInput, sourceUserId: string | undefined, targetUserId: string | undefined) {
	if (input.sourceProfileId === input.targetProfileId) {
		throw new DomainError("validation", "Source and target profiles must differ", {
			code: "progress_transfer.same_profile",
		});
	}

	for (const [profileId, userId] of [
		[input.sourceProfileId, sourceUserId],
		[input.targetProfileId, targetUserId],
	] as const) {
		if (userId !== input.userId) {
			throw new DomainError("not_found", `Profile is not owned by the requested account: ${profileId}`, {
				code: "progress_transfer.foreign_profile",
				params: { profileId },
			});
		}
	}
}

function progressValues(row: {
	mediaFileId: string;
	position: number;
	duration: number;
	completed: boolean;
	audioStreamIndex: number | null;
	subtitleId: string | null;
}): NewProgressRow {
	return {
		mediaFileId: row.mediaFileId,
		position: row.position,
		duration: row.duration,
		completed: row.completed,
		audioStreamIndex: row.audioStreamIndex,
		subtitleId: row.subtitleId,
	};
}

function historyValues(row: { mediaFileId: string; durationWatched: number | null; isFullWatch: boolean; watchedAt: Date }): NewHistoryRow {
	return {
		mediaFileId: row.mediaFileId,
		durationWatched: row.durationWatched,
		isFullWatch: row.isFullWatch,
		watchedAt: row.watchedAt,
	};
}

function utcDayKey(watchedAt: Date): string {
	return watchedAt.toISOString().slice(0, 10);
}

/** Builds the exact write set without touching the database; the same plan drives preview and execution. */
async function buildPlan(input: SeriesProgressTransferInput): Promise<TransferPlan> {
	const series = await findSeries(input.metadataId);
	if (series?.type !== "tv_show") {
		throw new DomainError("not_found", `Series not found: ${input.metadataId}`, {
			code: "progress_transfer.foreign_series",
			params: { metadataId: input.metadataId },
		});
	}

	const mediaFileIds = await findSeriesMediaFileIds(series.id);
	const [sourceProgress, targetProgress, sourceHistory, targetHistory] = await Promise.all([
		findProgressRows(input.sourceProfileId, mediaFileIds),
		findProgressRows(input.targetProfileId, mediaFileIds),
		findHistoryRows(input.sourceProfileId, mediaFileIds),
		findHistoryRows(input.targetProfileId, mediaFileIds),
	]);
	if (sourceProgress.length === 0 && sourceHistory.length === 0) {
		throw new DomainError("validation", "The source profile has no progress for this series", {
			code: "progress_transfer.no_progress",
			params: { metadataId: series.id, profileId: input.sourceProfileId },
		});
	}

	const plan: TransferPlan = {
		...EMPTY_COUNTS,
		progressInserts: [],
		progressUpdates: [],
		historyInserts: [],
		historyUpdates: [],
		sourceProgressIds: sourceProgress.map((row) => row.id),
		sourceHistoryIds: sourceHistory.map((row) => row.id),
	};
	const targetProgressByFile = new Map(targetProgress.map((row) => [row.mediaFileId, row]));
	const targetHistoryByDay = new Map(targetHistory.map((row) => [`${row.mediaFileId}:${utcDayKey(row.watchedAt)}`, row]));

	for (const row of sourceProgress) {
		const existing = targetProgressByFile.get(row.mediaFileId);
		if (!existing) {
			plan.progressInserts.push(progressValues(row));
			plan.progressCopied++;
		} else if (row.updatedAt.getTime() > existing.updatedAt.getTime()) {
			plan.progressUpdates.push({ id: existing.id, values: progressValues(row) });
			plan.progressUpdated++;
		} else {
			plan.progressSkipped++;
		}
	}

	for (const row of sourceHistory) {
		const existing = targetHistoryByDay.get(`${row.mediaFileId}:${utcDayKey(row.watchedAt)}`);
		if (!existing) {
			plan.historyInserts.push(historyValues(row));
			plan.historyCopied++;
		} else if (row.watchedAt.getTime() > existing.watchedAt.getTime()) {
			plan.historyUpdates.push({ id: existing.id, values: historyValues(row) });
			plan.historyUpdated++;
		} else {
			plan.historySkipped++;
		}
	}

	if (input.mode === "move") {
		plan.sourceProgressDeleted = sourceProgress.length;
		plan.sourceHistoryDeleted = sourceHistory.length;
	}

	return plan;
}

async function assertOwnedProfiles(input: SeriesProgressTransferInput): Promise<void> {
	const [source, target] = await Promise.all([
		profilesRepository.findByUserAndId(input.userId, input.sourceProfileId),
		profilesRepository.findByUserAndId(input.userId, input.targetProfileId),
	]);
	assertValidInput(input, source?.userId, target?.userId);
}

/** Read-only preview: validates everything and returns the write counts without starting a transaction. */
export const previewSeriesProgressTransfer = (input: SeriesProgressTransferInput): Promise<SeriesProgressTransferPreview> =>
	runSafely(adminLog, "previewSeriesProgressTransfer", async () => {
		// awaits: sequential — profile ownership is refused before any series data is read
		await assertOwnedProfiles(input);
		const plan = await buildPlan(input);

		return {
			sourceProfileId: input.sourceProfileId,
			targetProfileId: input.targetProfileId,
			metadataId: input.metadataId,
			mode: input.mode,
			collisionRule: "newest_watched_at_wins",
			dryRun: true,
			counts: {
				progressCopied: plan.progressCopied,
				progressUpdated: plan.progressUpdated,
				progressSkipped: plan.progressSkipped,
				historyCopied: plan.historyCopied,
				historyUpdated: plan.historyUpdated,
				historySkipped: plan.historySkipped,
				sourceProgressDeleted: plan.sourceProgressDeleted,
				sourceHistoryDeleted: plan.sourceHistoryDeleted,
			},
		};
	});

/** Copies or moves the series' rows in one transaction, then audits source, target and counts. */
export const transferSeriesProgress = (
	input: SeriesProgressTransferInput,
	context?: AdminAuditContext,
): Promise<SeriesProgressTransferResult> =>
	runSafely(adminLog, "transferSeriesProgress", async () => {
		// awaits: sequential — profile ownership is refused before any series data is read
		await assertOwnedProfiles(input);
		const plan = await buildPlan(input);
		const now = new Date();

		await databaseFactory.transaction(async (tx) => {
			await insertProgressRows(input.targetProfileId, plan.progressInserts, now, tx);
			await updateProgressRows(plan.progressUpdates, now, tx);
			await insertHistoryRows(input.targetProfileId, plan.historyInserts, now, tx);
			await updateHistoryRows(plan.historyUpdates, now, tx);
			if (input.mode === "move") {
				await deleteProgressRows(input.sourceProfileId, plan.sourceProgressIds, tx);
				await deleteHistoryRows(plan.sourceHistoryIds, tx);
			}
		});

		const counts = {
			progressCopied: plan.progressCopied,
			progressUpdated: plan.progressUpdated,
			progressSkipped: plan.progressSkipped,
			historyCopied: plan.historyCopied,
			historyUpdated: plan.historyUpdated,
			historySkipped: plan.historySkipped,
			sourceProgressDeleted: plan.sourceProgressDeleted,
			sourceHistoryDeleted: plan.sourceHistoryDeleted,
		};
		recordAuditSafe(
			{
				action: "update",
				resourceType: "series_progress_transfer",
				resourceId: input.metadataId,
				after: {
					sourceProfileId: input.sourceProfileId,
					targetProfileId: input.targetProfileId,
					mode: input.mode,
					collisionRule: "newest_watched_at_wins",
					counts,
				},
				context,
			},
			adminLog.logger,
		);

		return {
			sourceProfileId: input.sourceProfileId,
			targetProfileId: input.targetProfileId,
			metadataId: input.metadataId,
			mode: input.mode,
			collisionRule: "newest_watched_at_wins",
			applied: true,
			counts,
		};
	});
