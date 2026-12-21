import type { AdminUpdateRelease } from "@reelvault/sdk/common";

import { notificationsRepository } from "@/repositories/notifications/notifications.repository";
import { notificationsService } from "@/services/notifications/core/notifications.service";
import type { UpdateComponent } from "@/services/updates/update-environment.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { updateCheckService } from "./update-check.service";

const UPDATE_NOTIFICATION_TYPE = "update_available";
// Stable i18n keys — the frontend renders the localized text from the key plus
// the interpolation data (server-owned strings stay language-neutral).
const TITLE_KEYS: Record<UpdateComponent, string> = {
	server: "notification.update_available_server",
	web: "notification.update_available_web",
};

export const updateNotificationService = {
	serviceName: "UpdateNotificationService",
	logger: createLogger("UpdateNotificationService"),

	/**
	 * Refreshes both release checks and, when a newer version exists, sends one
	 * notification per administrator for each component. De-duplicated by
	 * (version, component) — the same release never notifies twice.
	 */
	async notifyIfUpdateAvailable(forceCheck = true): Promise<boolean> {
		return await runSafely(updateNotificationService, "notifyIfUpdateAvailable", async () => {
			await updateCheckService.checkLatest(forceCheck);
			const state = updateCheckService.getState();
			const [notifiedServer, notifiedWeb] = await Promise.all([
				notifyComponent("server", state.serverLatest, state.serverUpdateAvailable),
				notifyComponent("web", state.webLatest, state.webUpdateAvailable && !state.webRequiresServerUpdate),
			]);

			return notifiedServer || notifiedWeb;
		});
	},
};

async function notifyComponent(component: UpdateComponent, release: AdminUpdateRelease | null, updateAvailable: boolean): Promise<boolean> {
	if (!(release && updateAvailable)) return false;

	const alreadyNotified = await notificationsRepository.existsForVersion(UPDATE_NOTIFICATION_TYPE, release.version, component);
	if (alreadyNotified) return false;

	const recipients = await notificationsService.createForAdministrators(
		{
			type: UPDATE_NOTIFICATION_TYPE,
			title: TITLE_KEYS[component],
			data: { version: release.version, component, releaseUrl: release.url },
			link: "/admin/updates",
		},
		{ skipOwnershipCheck: true },
	);
	updateNotificationService.logger.info("Notified administrators about a new release", { component, version: release.version, recipients });

	return true;
}
