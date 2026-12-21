import { join } from "node:path";

import { resolveWebVersion } from "@/config/server/web-dist.utils";
import { SERVER_VERSION } from "@/config/version.constants";
import type { UpdateHistoryComponents } from "@/integrations/drizzle-orm/schemas/updates/update-history.schema";
import { adminFailureNotificationService } from "@/services/admin/dashboard/admin-failure-notification.service";
import { publishMaintenanceProgress } from "@/services/admin/database/maintenance-progress.publisher";
import { readInstalledServerVersion, readInstalledWebVersion, type UpdateComponent } from "@/services/updates/update-environment.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { removeTree } from "@/utils/filesystem/directory.utils";

import type { InstallAllReleases } from "./preconditions.guard";
import type { UpdateInstallState, UpdateJob, UpdateJobState, UpdateProgressTerminal } from "./update-install.types";

/** A SHA256SUMS listing is a few lines per asset; a megabyte is far beyond any release. */
export const CHECKSUM_LISTING_MAX_BYTES = 1024 * 1024;

export function checksumListingTooLarge(): DomainError {
	return new DomainError("validation", "The release checksum listing is larger than expected", { code: "update.checksums_missing" });
}

/** Rollback reports its own stage names for the swap; the status DTO keeps the existing job states. */
function stageOf(job: UpdateJob): UpdateJobState | "rollback.swapping" {
	if (job.action === "update-rollback" && job.state === "swapping") return "rollback.swapping";

	return job.state;
}

/** Emits the job's stage to admins, with the operation id from the confirmation (or a generated one). */
export function publishJobProgress(job: UpdateJob, stage: string, message: string | null = null, terminal?: UpdateProgressTerminal): void {
	publishMaintenanceProgress({
		operationId: job.operationId,
		action: job.action,
		stage,
		target: job.target,
		percent: job.progressPercent,
		...(message ? { message } : {}),
		completed: terminal === "completed",
		failed: terminal === "failed",
	});
}

/**
 * Moves the running job to a new stage. A combined install passes `target` to name the component it is now working
 * on; otherwise the job keeps its target.
 */
export function setJob(
	state: UpdateInstallState,
	jobState: UpdateJobState,
	progressPercent: number,
	message: string | null,
	target?: UpdateComponent,
): void {
	if (!state.job) return;

	state.job = { ...state.job, target: target ?? state.job.target, state: jobState, progressPercent, message };
	publishJobProgress(state.job, stageOf(state.job), message);
}

export function beginJob(state: UpdateInstallState, job: Omit<UpdateJob, "startedAt">, initialStage?: string): void {
	const started: UpdateJob = { ...job, startedAt: new Date().toISOString() };
	state.job = started;
	publishJobProgress(started, initialStage ?? stageOf(started));
}

/** The version a run replaces: the installed server layout (the rollback marker's source of truth), or the installed web UI. */
export function installedVersion(state: UpdateInstallState, target: UpdateComponent): string | null {
	if (target === "server") return readInstalledServerVersion(state.root) ?? SERVER_VERSION;

	return readInstalledWebVersion(state.root) ?? resolveWebVersion();
}

/** The version each component runs before a combined install and the version it runs after. */
export function installAllComponentVersions(state: UpdateInstallState, releases: InstallAllReleases): UpdateHistoryComponents {
	return {
		server: { fromVersion: installedVersion(state, "server"), toVersion: releases.server.release.version },
		web: { fromVersion: installedVersion(state, "web"), toVersion: releases.web.release.version },
	};
}

export function setLastError(state: UpdateInstallState, target: UpdateComponent, message: string | null): void {
	if (target === "server") state.lastServerError = message;
	else state.lastWebError = message;
}

/** Ends a failed install or rollback: keeps the error code on the component, clears the job and notifies the admins. */
export function recordComponentFailure(
	state: UpdateInstallState,
	target: UpdateComponent,
	failure: { errorCode: string; error: unknown; logMessage: string; notifiedVersion: string | null },
): void {
	setLastError(state, target, failure.errorCode);
	const job = state.job;
	state.job = null;
	if (job) publishJobProgress(job, "failed", failure.errorCode, "failed");
	state.logger.error(failure.logMessage, failure.error);
	adminFailureNotificationService.notifyUpdateFailed(target, failure.notifiedVersion);
}

/** Checkpoint between stages: a cancelled install stops here, before anything is replaced. */
export function assertNotCancelled(state: UpdateInstallState): void {
	if (state.cancelController?.signal.aborted) {
		throw new DomainError("conflict", "The update was cancelled", { code: "update.cancelled" });
	}
}

/**
 * Removes update scratch trees asynchronously. The trees are independent, so they are removed together; a
 * directory that cannot be removed is reported through `onError` and left for the next boot cleanup, never
 * failing the caller's outcome.
 */
export async function removeScratchDirectories(
	state: UpdateInstallState,
	directories: readonly string[],
	onError?: (dir: string, error: unknown) => void,
): Promise<void> {
	await Promise.all(
		directories.map(async (dir) => {
			try {
				await removeTree(join(state.root, dir));
			} catch (error) {
				onError?.(dir, error);
			}
		}),
	);
}
