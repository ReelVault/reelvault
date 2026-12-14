import type { AdminUpdateStatus, Permission } from "@reelvault/sdk/common";
import { resolveWebApiContractVersion, resolveWebVersion } from "@/config/server/web-dist.utils";
import { API_CONTRACT_VERSION, SERVER_VERSION } from "@/config/version.constants";
import { updateActions } from "@/services/auth/permissions/admin-actions.service";
import { cataloguedErrorCode } from "@/utils/errors/domain.errors";
import { updateCheckService } from "./update-check.service";
import { contractCompatibilityOf } from "./update-contract.utils";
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
	const job = updateInstallService.getJob();

	const status: AdminUpdateStatus = {
		serverVersion: SERVER_VERSION,
		webVersion: resolveWebVersion(),
		...state,
		installType,
		flavor: installType === "archive" ? updateInstallService.getFlavor() : null,
		environment: describeUpdateEnvironment(),
		serverRollbackAvailable: updateInstallService.isRollbackAvailable("server"),
		webRollbackAvailable: updateInstallService.isRollbackAvailable("web"),
		serverLastErrorCode: cataloguedErrorCode(updateInstallService.getLastError("server") ?? state.serverLastError, "update.check_failed"),
		webLastErrorCode: cataloguedErrorCode(updateInstallService.getLastError("web") ?? state.webLastError, "update.check_failed"),
		job,
	};
	const compatibility = contractCompatibilityOf({
		serverContract: API_CONTRACT_VERSION,
		webContract: resolveWebApiContractVersion(),
		combinedInstallRunning: job?.action === "update-install-all",
	});
	const withCompatibility: AdminUpdateStatus = compatibility === undefined ? status : { ...status, contractCompatibility: compatibility };
	if (!permissions) return withCompatibility;

	return {
		...withCompatibility,
		actions: updateActions({ permissions, status, activeStreams: updateInstallService.countActiveStreams() }),
	};
}
