import { DISCARD_DIR, PENDING_DIR, STAGING_DIR, type UpdateComponent } from "@/services/updates/update-environment.utils";
import { updateHistoryService } from "@/services/updates/update-history.service";
import { readPreviousVersion } from "@/services/updates/update-swap.utils";
import { DomainError } from "@/utils/domain.errors";
import { detach, detachCatching } from "@/utils/promise.utils";
import { runInstall } from "./install.runner";
import {
	assertDiskSpace,
	assertInstallSupported,
	assertNewerReleaseAvailable,
	assertNoActiveStreams,
	assertRollbackPreconditions,
} from "./preconditions.guard";
import { recordRollback, runRollback } from "./rollback.service";
import type { UpdateActionOptions, UpdateInstallState, UpdateJobState } from "./shared.types";
import { beginJob, installedVersion, publishJobProgress, removeScratchDirectories, setLastError } from "./shared.utils";

/** An install can be cancelled until its first file is replaced; the swap itself always completes. */
const CANCELLABLE_STATES: ReadonlySet<UpdateJobState> = new Set(["downloading", "verifying", "extracting"]);

export async function startInstall(
	state: UpdateInstallState,
	target: UpdateComponent,
	actorUserId: string | null,
	options: UpdateActionOptions,
): Promise<{ started: boolean; target: UpdateComponent; version: string }> {
	// Cheap local preconditions run before the GitHub check: a stream-blocked or
	// unsupported install must not spend the release API budget.
	assertInstallSupported(state);
	assertNoActiveStreams(state, target, options.force === true);
	const release = await assertNewerReleaseAvailable(state, target);
	await assertDiskSpace(state, target, release);

	state.cancelController = new AbortController();
	beginJob(state, {
		target,
		state: "downloading",
		progressPercent: 5,
		message: null,
		targetVersion: release.version,
		operationId: options.operationId ?? crypto.randomUUID(),
		action: "update-install",
	});
	setLastError(state, target, null);
	// The run is on record before any restart it may trigger, so the row survives the restart.
	const historyId = await updateHistoryService.begin({
		action: "install",
		target,
		fromVersion: installedVersion(state, target),
		toVersion: release.version,
		actorUserId,
	});

	detach(runInstall(state, target, release, historyId));

	return { started: true, target, version: release.version };
}

export function startRollback(
	state: UpdateInstallState,
	target: UpdateComponent,
	actorUserId: string | null,
	options: UpdateActionOptions,
): { started: boolean; target: UpdateComponent; version: string } {
	assertRollbackPreconditions(state, target);
	assertNoActiveStreams(state, target, options.force === true);
	const restoredVersion = readPreviousVersion(state.root, target);
	const fromVersion = installedVersion(state, target);

	beginJob(
		state,
		{
			target,
			state: "swapping",
			progressPercent: 90,
			message: null,
			targetVersion: restoredVersion,
			operationId: options.operationId ?? crypto.randomUUID(),
			action: "update-rollback",
		},
		"rollback.preparing",
	);
	if (state.job) publishJobProgress(state.job, "rollback.swapping");

	const failure = runRollback(state, target);
	// The swap already happened; a history write that fails is logged, never left as an unhandled rejection.
	detachCatching(recordRollback(state, { target, fromVersion, restoredVersion, actorUserId }, failure), (error) =>
		state.logger.error("Failed to record the update rollback", error, { target }),
	);
	// A failed swap is reported to the caller as the failure, not as a started rollback.
	if (failure) throw new DomainError("internal", `Rolling back the ${target} update failed`, { code: failure });

	return { started: true, target, version: restoredVersion };
}

/**
 * Stops an install that has not replaced any file yet. The download aborts at once; the
 * extraction and checksum stages stop at their next checkpoint. A swap in progress always completes.
 */
export function cancelInstall(state: UpdateInstallState, target: UpdateComponent): { target: UpdateComponent } {
	const job = state.job;
	if (!job || job.target !== target) {
		throw new DomainError("not_found", `No ${target} update is running`, { code: "update.not_running" });
	}
	if (!CANCELLABLE_STATES.has(job.state)) {
		throw new DomainError("conflict", "The update is already replacing files and can no longer be cancelled", {
			code: "update.not_cancellable",
			params: { state: job.state },
		});
	}

	state.cancelController?.abort();

	return { target };
}

/** Removes scratch directories left behind by an interrupted update. */
export function cleanupStaleArtifacts(state: UpdateInstallState): void {
	if (state.job) return;

	removeScratchDirectories(state, [STAGING_DIR, PENDING_DIR, DISCARD_DIR], (dir, error) =>
		state.logger.debug("Could not remove stale update directory", { dir, error }),
	);
}
