import { join } from "node:path";
import type { MaintenanceAction } from "@reelvault/sdk/common";
import { resolveWebVersion } from "@/config/server/web-dist.utils";
import { SERVER_VERSION } from "@/config/version.constants";
import type { ArchiveFetcher } from "@/plugins/catalog/plugin-package/download.fetcher";
import { adminFailureNotificationService } from "@/services/admin/admin-failure-notification.service";
import { publishMaintenanceProgress } from "@/services/admin/maintenance-progress.publisher";
import {
	readInstalledWebVersion,
	type UpdateComponent,
	type UpdateFlavor,
	type UpdateInstallType,
} from "@/services/updates/update-environment.utils";
import { removeTreeSync } from "@/utils/directory.utils";
import { DomainError } from "@/utils/domain.errors";
import type { createLogger } from "@/utils/logger.utils";

/** Caller options for an install or rollback. `force` lets a server restart go ahead while streams play. */
export interface UpdateActionOptions {
	force?: boolean | undefined;
	/** Confirmation's operation id, used as the correlation id of the progress events. */
	operationId?: string | undefined;
}

export type UpdateJobState = "downloading" | "verifying" | "extracting" | "swapping" | "restarting";
export type UpdateProgressAction = Extract<MaintenanceAction, "update-install" | "update-rollback">;
export type UpdateProgressTerminal = "completed" | "failed";

export interface UpdateJob {
	target: UpdateComponent;
	state: UpdateJobState;
	progressPercent: number;
	message: string | null;
	startedAt: string;
	targetVersion: string;
	operationId: string;
	action: UpdateProgressAction;
}

/**
 * Restarts the server after the server component has been swapped. Windows
 * defers the swap itself to a post-exit script (running executables lock their
 * files). Web updates never restart — the static dist is live after the swap.
 */
export interface RestartScheduler {
	scheduleRestart(root: string): void;
}

/** The install service's collaborators and its mutable run state. */
export interface UpdateInstallState {
	readonly logger: ReturnType<typeof createLogger>;
	readonly restartScheduler: RestartScheduler;
	readonly archiveFetcher: ArchiveFetcher | undefined;
	readonly countActiveStreams: () => number;
	readonly root: string;
	readonly installType: UpdateInstallType;
	readonly flavor: UpdateFlavor;
	job: UpdateJob | null;
	cancelController: AbortController | null;
	lastServerError: string | null;
	lastWebError: string | null;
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

export function setJob(state: UpdateInstallState, jobState: UpdateJobState, progressPercent: number, message: string | null): void {
	if (!state.job) return;

	state.job = { ...state.job, state: jobState, progressPercent, message };
	publishJobProgress(state.job, stageOf(state.job), message);
}

export function beginJob(state: UpdateInstallState, job: Omit<UpdateJob, "startedAt">, initialStage?: string): void {
	const started: UpdateJob = { ...job, startedAt: new Date().toISOString() };
	state.job = started;
	publishJobProgress(started, initialStage ?? stageOf(started));
}

/** The version a run replaces: the running server, or the installed web UI. */
export function installedVersion(state: UpdateInstallState, target: UpdateComponent): string | null {
	if (target === "server") return SERVER_VERSION;

	return readInstalledWebVersion(state.root) ?? resolveWebVersion();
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

export function removeScratchDirectories(
	state: UpdateInstallState,
	directories: readonly string[],
	onError?: (dir: string, error: unknown) => void,
): void {
	for (const dir of directories) {
		try {
			removeTreeSync(join(state.root, dir));
		} catch (error) {
			onError?.(dir, error);
		}
	}
}
