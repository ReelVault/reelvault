import type {
	ActionDecision,
	AdminUpdateJobState,
	AdminUpdateStatus,
	AdminUser,
	DownloadStatus,
	Permission,
	PluginAdminStatus,
	ResourceActions,
	User,
} from "@reelvault/sdk/common";
import { getPermissions } from "./permission.service";

/**
 * Server-owned policy for the admin DTOs. A decision is either allowed or a
 * stable reason the client translates; it never carries a human-readable message.
 *
 * Shared with the B2a catalog action module only by convention: each module
 * keeps its own tiny `decision` helper so the two branches merge cleanly.
 */
function decision(allowed: boolean, reason?: string): ActionDecision {
	return reason === undefined ? { allowed } : { allowed, reason };
}

/** The caller whose permissions decide the actions attached to a DTO. */
export interface ActionViewer {
	actorUserId?: string | undefined;
	permissions: readonly Permission[];
}

/** Derive the viewer from the session the route already resolved. */
export function actionViewer(user: Pick<User, "id" | "role"> | null | undefined): ActionViewer {
	return { actorUserId: user?.id, permissions: getPermissions(user) };
}

export interface AdminUserActionsInput {
	permissions: readonly Permission[];
	target: Pick<AdminUser, "role">;
	isSelf: boolean;
	isLastAdmin: boolean;
}

/**
 * An admin may manage another account, but never themselves and never the
 * account that would be the last administrator left on the server.
 */
export function adminUserActions({ permissions, target, isSelf, isLastAdmin }: AdminUserActionsInput): ResourceActions {
	const hasPermission = permissions.includes("user.manage");
	let manageReason: string | undefined;
	let deleteReason: string | undefined;

	if (!hasPermission) {
		manageReason = "permission.denied";
		deleteReason = "permission.denied";
	} else if (isSelf) {
		manageReason = "user.self";
		deleteReason = "user.self";
	} else if (isLastAdmin && target.role === "admin") {
		deleteReason = "user.last_admin";
	}

	return {
		manage: decision(manageReason === undefined, manageReason),
		delete: decision(deleteReason === undefined, deleteReason),
	};
}

export interface PluginActionsInput {
	permissions: readonly Permission[];
	status: Pick<PluginAdminStatus, "state"> & {
		pinned?: boolean | undefined;
		errorCode?: string | undefined;
	};
}

/**
 * Plugin policy mapped onto the SDK action fields: `install` installs or updates
 * the package, `edit` configures it, `manage` enables or disables it, and
 * `delete` uninstalls it. A failed or unloaded plugin cannot be operated on.
 */
export function pluginActions({ permissions, status }: PluginActionsInput): ResourceActions {
	const hasPermission = permissions.includes("plugin.manage");
	const incompatible = status.state === "failed" || status.state === "unloaded";
	const disabled = status.state !== "enabled";

	if (!hasPermission) {
		const reason = "permission.denied";

		return {
			install: decision(false, reason),
			edit: decision(false, reason),
			manage: decision(false, reason),
			delete: decision(false, reason),
		};
	}

	let installReason: string | undefined;
	if (status.pinned === true) {
		installReason = "plugin.pinned";
	} else if (incompatible) {
		installReason = "plugin.incompatible";
	}

	let configureReason: string | undefined;
	if (incompatible) {
		configureReason = "plugin.incompatible";
	} else if (disabled) {
		configureReason = "plugin.disabled";
	}

	return {
		install: decision(installReason === undefined, installReason),
		edit: decision(configureReason === undefined, configureReason),
		manage: decision(!incompatible, incompatible ? "plugin.incompatible" : undefined),
		delete: decision(status.pinned !== true, status.pinned === true ? "plugin.pinned" : undefined),
	};
}

export interface UpdateActionsInput {
	permissions: readonly Permission[];
	status: Pick<
		AdminUpdateStatus,
		"serverUpdateAvailable" | "webUpdateAvailable" | "serverRollbackAvailable" | "webRollbackAvailable" | "installType"
	> & { job: Pick<AdminUpdateJobState, "state"> | null };
	/** A server install or rollback restarts the server and ends every stream. */
	activeStreams: number;
}

const CANCELLABLE_JOB_STATES = new Set<AdminUpdateJobState["state"]>(["downloading", "verifying", "extracting"]);

/** Install, rollback and cancel for one update status; streams block a restarting change. */
export function updateActions({ permissions, status, activeStreams }: UpdateActionsInput): ResourceActions {
	const hasPermission = permissions.includes("server.update");

	if (!hasPermission) {
		const reason = "permission.denied";

		return {
			install: decision(false, reason),
			rollback: decision(false, reason),
			cancel: decision(false, reason),
		};
	}

	const updateAvailable = status.serverUpdateAvailable || status.webUpdateAvailable;
	const rollbackAvailable = status.serverRollbackAvailable || status.webRollbackAvailable;
	const selfUpdateSupported = status.installType === "archive";
	const canInstall = selfUpdateSupported && updateAvailable;
	const canRollback = selfUpdateSupported && rollbackAvailable;
	let installReason: string | undefined;
	if (!canInstall) {
		installReason = "update.no_update";
	} else if (activeStreams > 0) {
		installReason = "update.active_streams";
	}

	let rollbackReason: string | undefined;
	if (!canRollback) {
		rollbackReason = "update.no_update";
	} else if (activeStreams > 0) {
		rollbackReason = "update.active_streams";
	}
	const cancellable = status.job !== null && CANCELLABLE_JOB_STATES.has(status.job.state);

	return {
		install: decision(installReason === undefined, installReason),
		rollback: decision(rollbackReason === undefined, rollbackReason),
		cancel: decision(cancellable, cancellable ? undefined : "update.cancel_unavailable"),
	};
}

export interface DownloadActionsInput {
	permissions: readonly Permission[];
	status: DownloadStatus;
}

/**
 * Downloads are self-service for a profile (`playback.play`) and manageable
 * server-wide for an administrator (`download.manage`). Ownership is checked by
 * the route before a DTO is returned, so it is not re-checked here. The SDK's
 * `refresh` field carries retry; `cancel` and `delete` keep their names.
 */
export function downloadActions({ permissions, status }: DownloadActionsInput): ResourceActions {
	const hasPermission = permissions.includes("download.manage") || permissions.includes("playback.play");

	if (!hasPermission) {
		const reason = "permission.denied";

		return {
			cancel: decision(false, reason),
			delete: decision(false, reason),
		};
	}

	const retryable = status === "failed" || status === "cancelled";
	const active = status === "pending" || status === "processing";

	return {
		// `refresh` is the SDK field for re-running a finished resource; here it retries the job.
		refresh: decision(retryable, retryable ? undefined : "download.not_retryable"),
		cancel: decision(active, active ? undefined : "download.cancel_unavailable"),
		delete: decision(true),
	};
}
