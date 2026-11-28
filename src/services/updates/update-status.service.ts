import type { AdminUpdateStatus, Permission } from "@reelvault/sdk/common";
import { resolveWebVersion } from "@/config/server/web-dist.utils";
import { SERVER_VERSION } from "@/config/version.constants";
import { updateActions } from "@/services/auth/admin-actions.service";
import { updateCheckService } from "./update-check.service";
import { describeUpdateEnvironment } from "./update-environment.utils";
import { updateInstallService } from "./update-install.service";

/**
 * Composes the admin update-status view from the check, install and
 * environment services. Shared by the update-status route and the dashboard.
 */
export async function buildUpdateStatus(forceCheck: boolean, permissions?: readonly Permission[]): Promise<AdminUpdateStatus> {
	await updateCheckService.checkLatest(forceCheck);
	const state = updateCheckService.getState();
	const installType = updateInstallService.getInstallType();

	const status: AdminUpdateStatus = {
		serverVersion: SERVER_VERSION,
		webVersion: resolveWebVersion(),
		...state,
		installType,
		flavor: installType === "archive" ? updateInstallService.getFlavor() : null,
		environment: describeUpdateEnvironment(),
		serverRollbackAvailable: updateInstallService.isRollbackAvailable("server"),
		webRollbackAvailable: updateInstallService.isRollbackAvailable("web"),
		serverLastErrorCode: updateInstallService.getLastError("server") ?? state.serverLastError,
		webLastErrorCode: updateInstallService.getLastError("web") ?? state.webLastError,
		job: updateInstallService.getJob(),
	};
	if (!permissions) return status;

	return {
		...status,
		actions: updateActions({ permissions, status, activeStreams: updateInstallService.countActiveStreams() }),
	};
}
