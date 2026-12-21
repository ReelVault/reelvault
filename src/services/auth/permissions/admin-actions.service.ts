import type {
	ActionDecision,
	AdminUpdateJobState,
	AdminUpdateStatus,
	AdminUser,
	DownloadStatus,
	ErrorCode,
	Permission,
	PluginAdminStatus,
	ResourceActions,
	User,
} from "@reelvault/sdk/common";

import { getPermissions } from "./permission.service";

/**
 * Server-owned policy for the admin DTOs. A decision is either allowed or a
 * stable code the client translates; it never carries a human-readable message.
 *
 * Shared with the B2a catalog action module only by convention: each module
 * keeps its own tiny `decision` helper so the two branches merge cleanly.
 */
function decision(allowed: boolean, code?: ErrorCode): ActionDecision {
	return allowed ? { allowed: true } : { allowed: false, code: code ?? "permission.denied" };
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
	let manageCode: ErrorCode | undefined;
	let deleteCode: ErrorCode | undefined;

	if (!hasPermission) {
		manageCode = "permission.denied";
		deleteCode = "permission.denied";
	} else if (isSelf) {
		manageCode = "user.self";
		deleteCode = "user.self";
	} else if (isLastAdmin && target.role === "admin") {
		deleteCode = "user.last_admin";
	}

	return {
		manage: decision(manageCode === undefined, manageCode),
		delete: decision(deleteCode === undefined, deleteCode),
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
 * `delete` uninstalls it. A failed plugin stays actionable because every action
 * retries its load (its record is status-only and the next load replaces it);
 * only a plugin that is no longer loaded cannot be operated on.
 */
export function pluginActions({ permissions, status }: PluginActionsInput): ResourceActions {
	const hasPermission = permissions.includes("plugin.manage");
	const incompatible = status.state === "unloaded";
	const failed = status.state === "failed";
	const disabled = status.state !== "enabled" && !failed;

	if (!hasPermission) {
		const code: ErrorCode = "permission.denied";

		return {
			install: decision(false, code),
			edit: decision(false, code),
			manage: decision(false, code),
			delete: decision(false, code),
		};
	}

	let installCode: ErrorCode | undefined;
	if (status.pinned === true) {
		installCode = "plugin.pinned";
	} else if (incompatible) {
		installCode = "plugin.incompatible";
	}

	let configureCode: ErrorCode | undefined;
	if (incompatible) {
		configureCode = "plugin.incompatible";
	} else if (disabled) {
		configureCode = "plugin.disabled";
	}

	return {
		install: decision(installCode === undefined, installCode),
		edit: decision(configureCode === undefined, configureCode),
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
		const code: ErrorCode = "permission.denied";

		return {
			install: decision(false, code),
			rollback: decision(false, code),
			cancel: decision(false, code),
		};
	}

	const updateAvailable = status.serverUpdateAvailable || status.webUpdateAvailable;
	const rollbackAvailable = status.serverRollbackAvailable || status.webRollbackAvailable;
	const selfUpdateSupported = status.installType === "archive";
	const canInstall = selfUpdateSupported && updateAvailable;
	const canRollback = selfUpdateSupported && rollbackAvailable;
	let installCode: ErrorCode | undefined;
	if (!canInstall) {
		installCode = "update.no_update";
	} else if (activeStreams > 0) {
		installCode = "update.active_streams";
	}

	let rollbackCode: ErrorCode | undefined;
	if (!canRollback) {
		rollbackCode = "update.no_update";
	} else if (activeStreams > 0) {
		rollbackCode = "update.active_streams";
	}
	const cancellable = status.job !== null && CANCELLABLE_JOB_STATES.has(status.job.state);

	return {
		install: decision(installCode === undefined, installCode),
		rollback: decision(rollbackCode === undefined, rollbackCode),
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
		const code: ErrorCode = "permission.denied";

		return {
			cancel: decision(false, code),
			delete: decision(false, code),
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
