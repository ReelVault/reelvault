import { DISCARD_DIR, PENDING_DIR, STAGING_DIR, type UpdateComponent } from "@/services/updates/update-environment.utils";
import { updateHistoryService } from "@/services/updates/update-history.service";
import { readPreviousMetadata } from "@/services/updates/update-swap.utils";
import { detach, detachCatching } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";

import { runInstallAll } from "./install-all.runner";
import { runInstall } from "./install.runner";
import {
	assertDiskSpace,
	assertInstallAllReleases,
	assertInstallSupported,
	assertNewerReleaseAvailable,
	assertNoActiveStreams,
	assertRollbackPreconditions,
} from "./preconditions.guard";
import { recordRollback, runRollback } from "./rollback.service";
import type { UpdateActionOptions, UpdateInstallState, UpdateJobState } from "./update-install.types";
import {
	beginJob,
	installAllComponentVersions,
	installedVersion,
	publishJobProgress,
	removeScratchDirectories,
	setLastError,
} from "./update-install.utils";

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
	// The job reaches the state only after the checks below, which await. Claim the start first,
	// so a second start cannot pass the job guard while this one waits.
	assertNoInstallStarting(state);
	state.installStarting = true;
	try {
		// A boot cleanup of stale scratch may still be deleting: wait for it instead of
		// racing it with this install's staging (see cleanupStaleArtifacts).
		// awaits: sequential — the cleanup settles before this install prepares anything
		await settleStaleCleanup(state);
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
	} finally {
		state.installStarting = false;
	}
}

/**
 * Starts one combined install of the server and the web UI. Both archives are verified and staged before the first
 * file is replaced, and one history run records both component versions.
 */
export async function startInstallAll(
	state: UpdateInstallState,
	actorUserId: string | null,
	options: UpdateActionOptions,
): Promise<{ started: boolean; versions: { server: string; web: string } }> {
	assertNoInstallStarting(state);
	state.installStarting = true;
	try {
		// awaits: sequential — the cleanup settles before this install prepares anything
		await settleStaleCleanup(state);
		// The local checks inside run before the release lookup, so a stream-blocked install spends no release API budget.
		const releases = await assertInstallAllReleases(state, options.force === true);

		state.cancelController = new AbortController();
		beginJob(state, {
			target: "server",
			state: "downloading",
			progressPercent: 5,
			message: null,
			targetVersion: releases.server.release.version,
			operationId: options.operationId ?? crypto.randomUUID(),
			action: "update-install-all",
		});
		setLastError(state, "server", null);
		setLastError(state, "web", null);
		// The run is on record before any restart it may trigger, so the row survives the restart.
		const historyId = await updateHistoryService.begin({
			action: "install",
			target: "server",
			fromVersion: installedVersion(state, "server"),
			toVersion: releases.server.release.version,
			actorUserId,
			components: installAllComponentVersions(state, releases),
		});

		detach(runInstallAll(state, releases, historyId));

		return { started: true, versions: { server: releases.server.release.version, web: releases.web.release.version } };
	} finally {
		state.installStarting = false;
	}
}

function assertNoInstallStarting(state: UpdateInstallState): void {
	if (state.installStarting)
		throw new DomainError("conflict", "An update is already in progress", { code: "update.install_already_running" });
}

export async function startRollback(
	state: UpdateInstallState,
	target: UpdateComponent,
	actorUserId: string | null,
	options: UpdateActionOptions,
): Promise<{ started: boolean; target: UpdateComponent; version: string }> {
	assertRollbackPreconditions(state, target);
	assertNoInstallStarting(state);
	// Claim the start across the cleanup await, exactly as an install does: a start that
	// arrives in that window must be refused, never run beside this rollback.
	state.installStarting = true;
	try {
		assertNoActiveStreams(state, target, options.force === true);
		// The rollback displaces trees into the discard area the boot cleanup may still be deleting.
		await settleStaleCleanup(state);
		const previous = readPreviousMetadata(state.root, target);
		const restoredVersion = previous.version;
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
		detachCatching(
			recordRollback(state, { target, fromVersion, restoredVersion, actorUserId, backupFileName: previous.backupFileName }, failure),
			(error) => state.logger.error("Failed to record the update rollback", error, { target }),
		);
		// A failed swap is reported to the caller as the failure, not as a started rollback.
		if (failure) throw new DomainError("internal", `Rolling back the ${target} update failed`, { code: failure });

		return { started: true, target, version: restoredVersion };
	} finally {
		state.installStarting = false;
	}
}

/**
 * Stops an install that has not replaced any file yet. The download aborts at once; the
 * extraction and checksum stages stop at their next checkpoint. A swap in progress always completes.
 */
export function cancelInstall(state: UpdateInstallState, target: UpdateComponent): { target: UpdateComponent } {
	const job = state.job;
	// A combined install is one job for both components, so either component's cancel stops it.
	if (!job || (job.action !== "update-install-all" && job.target !== target)) {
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

/**
 * Removes scratch directories left behind by an interrupted update, including discard trees whose detached
 * delete never finished. Started after the listener is up, so a large discard tree never delays boot; an
 * install that starts meanwhile awaits it (settleStaleCleanup) instead of racing it, and one that already
 * claimed the state keeps its scratch (the no-job guard).
 * Interrupted POSIX swaps are recovered by the launcher before the process starts.
 */
export async function cleanupStaleArtifacts(state: UpdateInstallState): Promise<void> {
	if (state.job || state.installStarting) return;

	const cleanup = removeScratchDirectories(state, [STAGING_DIR, PENDING_DIR, DISCARD_DIR], (dir, error) =>
		state.logger.debug("Could not remove stale update directory", { dir, error }),
	);
	// Kept on the state: a start that comes in while this runs awaits it instead of racing it.
	state.staleCleanup = cleanup;
	await cleanup;
}

/** Waits for the boot cleanup of stale update scratch while it runs; a no-op once it finished or never started. */
async function settleStaleCleanup(state: UpdateInstallState): Promise<void> {
	const cleanup = state.staleCleanup;
	if (cleanup) await cleanup;
}
