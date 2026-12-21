import { PENDING_DIR, STAGING_DIR, type UpdateComponent } from "@/services/updates/update-environment.utils";
import { updateHistoryService } from "@/services/updates/update-history.service";
import { swapBackFromPrevious } from "@/services/updates/update-swap.utils";
import { detachCatching } from "@/utils/async/promise.utils";
import { errorCodeOf } from "@/utils/errors/domain.errors";

import {
	installedServerVersion,
	stageServerRelease,
	stageWebRelease,
	swapStagedServerRelease,
	swapStagedWebRelease,
} from "./apply.service";
import {
	cleanupDownload,
	downloadVerifiedArchive,
	finishCancelledInstall,
	startPreUpdateCheck,
	type VerifiedDownload,
} from "./install.runner";
import type { InstallAllReleases } from "./preconditions.guard";
import type { UpdateInstallState } from "./update-install.types";
import { assertNotCancelled, publishJobProgress, recordComponentFailure, removeScratchDirectories, setJob } from "./update-install.utils";

const DESCRIPTION = "Combined update install";

/**
 * Runs one combined install of the server and the web UI. Both archives are downloaded, verified and staged before the
 * first file is replaced. The web UI is swapped first and goes live at once; the server is swapped last, because its
 * restart ends the process. A failure restores what this run replaced, in reverse, and records one failed history run
 * against the component that failed. Never rejects into the detached caller.
 */
export async function runInstallAll(state: UpdateInstallState, releases: InstallAllReleases, historyId: string | null): Promise<void> {
	const downloads: Array<{ target: UpdateComponent; download: VerifiedDownload }> = [];
	// The components this run replaced, in replacement order.
	const replaced: UpdateComponent[] = [];
	// The component whose step is running; a failure is recorded against it.
	let current: UpdateComponent = "server";
	try {
		// The backup takes seconds on a large database and depends on nothing the downloads produce,
		// so it runs while both archives download; the swap below still waits for it.
		const preCheck = startPreUpdateCheck(state, historyId);
		detachCatching(preCheck, (error) => state.logger.debug("Pre-update database check failed while the downloads ran", { error }));
		const server = await downloadVerifiedArchive(state, "server", releases.server.release);
		downloads.push({ target: "server", download: server });
		current = "web";
		const web = await downloadVerifiedArchive(state, "web", releases.web.release);
		downloads.push({ target: "web", download: web });

		current = "server";
		setJob(state, "verifying", 70, "database backup");
		const { note, backupFileName } = await preCheck;
		current = "web";
		const stagedWeb = await stageWebRelease(state, web.filePath);
		current = "server";
		const stagedServer = await stageServerRelease(state, server.filePath);
		assertNotCancelled(state);

		current = "web";
		setJob(state, "swapping", 90, null, "web");
		swapStagedWebRelease(state, stagedWeb, backupFileName);
		replaced.push("web");

		current = "server";
		setJob(state, "swapping", 92, null, "server");
		// Read before the swap replaces the live layout; the Windows post-exit script records it as the marker.
		const replacedServerVersion = installedServerVersion(state);
		if (await swapStagedServerRelease(state, stagedServer, backupFileName)) replaced.push("server");

		// The commit point: the restart ends this process, and the restarted server takes over the job state.
		setJob(state, "restarting", 97, note, "server");
		state.restartScheduler.scheduleRestart(state.root, replacedServerVersion);
		if (state.job) publishJobProgress(state.job, "completed", "restart scheduled", "completed");
	} catch (error) {
		// Only a cancel before the first swap is a cancelled run; after it, the run has changed files and must roll back.
		if (state.cancelController?.signal.aborted && replaced.length === 0) {
			try {
				await finishCancelledInstall(state, DESCRIPTION, historyId);
			} catch (historyError) {
				state.logger.warn("Could not record the cancelled update", { error: historyError });
			}

			return;
		}

		// A restore that fails leaves the components in an unknown mix, so its code replaces the install's own code.
		const errorCode = restoreReplaced(state, replaced) ?? errorCodeOf(error, "update.install_failed");
		recordComponentFailure(state, current, {
			errorCode,
			error,
			logMessage: `${DESCRIPTION} failed while the ${current} component was being installed`,
			notifiedVersion: releases[current].release.version,
		});
		// staging cleanup must never mask the original failure
		await removeScratchDirectories(state, [STAGING_DIR, PENDING_DIR]);
		try {
			await updateHistoryService.fail(historyId, errorCode);
		} catch (historyError) {
			// The run is detached: a failed status write must not reject into an unhandled rejection.
			state.logger.warn("Could not record the failed update", { error: historyError });
		}
	} finally {
		await Promise.all(downloads.map(({ target, download }) => cleanupDownload(state, target, download)));
	}
}

/** Restores every component this run replaced, newest first. Returns the rollback's failure code when a restore fails. */
function restoreReplaced(state: UpdateInstallState, replaced: readonly UpdateComponent[]): string | null {
	let failure: string | null = null;
	for (let index = replaced.length - 1; index >= 0; index--) {
		const component = replaced[index];
		if (!component) continue;
		try {
			swapBackFromPrevious(state.root, component);
		} catch (error) {
			state.logger.error(`Restoring the ${component} component after a failed combined update failed`, error);
			failure = "update.install_rollback_failed";
		}
	}

	return failure;
}
