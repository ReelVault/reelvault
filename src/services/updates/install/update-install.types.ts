import type { MaintenanceAction } from "@reelvault/sdk/common";

import type { ArchiveFetcher } from "@/plugins/catalog/plugin-package/download.fetcher";
import type { UpdateComponent, UpdateFlavor, UpdateInstallType } from "@/services/updates/update-environment.utils";
import type { createLogger } from "@/utils/logging/logger.utils";

/** Caller options for an install or rollback. `force` lets a server restart go ahead while streams play. */
export interface UpdateActionOptions {
	force?: boolean | undefined;
	/** Confirmation's operation id, used as the correlation id of the progress events. */
	operationId?: string | undefined;
}

export type UpdateJobState = "downloading" | "verifying" | "extracting" | "swapping" | "restarting";
export type UpdateProgressAction = Extract<MaintenanceAction, "update-install" | "update-install-all" | "update-rollback">;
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
	/** `replacedVersion` is the version being swapped out, read before the swap; the Windows post-exit script records it as the rollback marker. */
	scheduleRestart(root: string, replacedVersion: string): void;
	/** A server rollback: POSIX swaps back in-process before scheduling; on Windows the post-exit script restores `.previous/`. */
	scheduleRollbackRestart(root: string): void;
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
	/** Claimed by a start that is still checking its preconditions; the job is not on the state yet. */
	installStarting?: boolean;
	/** The boot cleanup of stale update scratch, kept so an install that starts while it runs awaits it. */
	staleCleanup?: Promise<void> | null;
	cancelController: AbortController | null;
	lastServerError: string | null;
	lastWebError: string | null;
}
