import type { ErrorCode } from "@reelvault/sdk/common";

import { SERVER_VERSION } from "@/config/version.constants";
import type { UpdateComponent } from "@/services/updates/update-environment.utils";
import { updateHistoryService } from "@/services/updates/update-history.service";
import { assertPreviousVersionBackup, swapBackFromPrevious } from "@/services/updates/update-swap.utils";
import { errorCodeOf } from "@/utils/errors/domain.errors";

import type { UpdateInstallState } from "./update-install.types";
import { publishJobProgress, recordComponentFailure, setJob } from "./update-install.utils";

/**
 * Swaps the previous version back into place. Returns the failure code, or null when the swap went through.
 * On Windows the server swap happens in the post-exit script, so this only marks the job as restarting.
 */
export function runRollback(state: UpdateInstallState, target: UpdateComponent): ErrorCode | null {
	try {
		if (target === "web") {
			// Static files — the rollback swap is live immediately, no restart.
			const restoredVersion = swapBackFromPrevious(state.root, "web");
			const job = state.job;
			state.job = null;
			if (job) publishJobProgress(job, "completed", null, "completed");
			state.logger.info(`Web UI rolled back to ${restoredVersion} — live without a restart`, {});
		} else if (process.platform === "win32") {
			// The swap of locked directories happens in the post-exit script; refuse here, as the POSIX
			// swap-back does, when the marker has no backed-up tree behind it.
			assertPreviousVersionBackup(state.root, "server");
			setJob(state, "restarting", 97, null);
		} else {
			const restoredVersion = swapBackFromPrevious(state.root, "server");
			setJob(state, "restarting", 97, null);
			state.logger.info(`Rolling server back to ${restoredVersion} — restarting`, { runningVersion: SERVER_VERSION });
		}
		if (target !== "web" && state.job) publishJobProgress(state.job, "completed", "restart scheduled", "completed");

		return null;
	} catch (error) {
		const errorCode = errorCodeOf(error, "update.rollback_failed");
		recordComponentFailure(state, target, { errorCode, error, logMessage: `Rollback for ${target} failed`, notifiedVersion: null });

		return errorCode;
	}
}

/**
 * Records a rollback run, then schedules the server restart when the swap went through.
 * The run is written before the restart, so the row survives the restart.
 */
export async function recordRollback(
	state: UpdateInstallState,
	run: {
		target: UpdateComponent;
		fromVersion: string | null;
		restoredVersion: string;
		actorUserId: string | null;
		backupFileName: string | null;
	},
	failure: string | null,
): Promise<void> {
	const historyId = await updateHistoryService.begin({
		action: "rollback",
		target: run.target,
		fromVersion: run.fromVersion,
		toVersion: run.restoredVersion,
		actorUserId: run.actorUserId,
		backupFileName: run.backupFileName,
	});
	if (failure) {
		await updateHistoryService.fail(historyId, failure);

		return;
	}
	if (run.target === "web") {
		await updateHistoryService.succeed(historyId);

		return;
	}

	state.restartScheduler.scheduleRollbackRestart(state.root);
}
