import { Elysia } from "elysia";
import { adminAnnouncementRoutes } from "./admin-announcement.routes";
import { adminApiKeysRoutes } from "./admin-api-keys.routes";
import { adminCollectionsRoutes } from "./admin-collections.routes";
import { adminCurationRoutes } from "./admin-curation.routes";
import { adminDatabaseRoutes } from "./admin-database.routes";
import { adminDownloadsRoutes } from "./admin-downloads.routes";
import { adminLiveSessionsRoutes } from "./admin-live-sessions.routes";
import { adminLogsRoutes } from "./admin-logs.routes";
import { adminMergeSplitRoutes } from "./admin-merge-split.routes";
import { adminPluginRoutes } from "./admin-plugin.routes";
import { adminProfilePoliciesRoutes } from "./admin-profile-policies.routes";
import { adminRegistrationInvitesRoutes } from "./admin-registration-invites.routes";
import { adminSettingsRoutes } from "./admin-settings.routes";
import { adminSidecarsRoutes } from "./admin-sidecars.routes";
import { adminStatusRoutes } from "./admin-status.routes";
import { adminSystemRoutes } from "./admin-system.routes";
import { adminTrickplayRoutes } from "./admin-trickplay.routes";
import { adminUpdateRoutes } from "./admin-update.routes";
import { adminUsersRoutes } from "./admin-users.routes";
import { adminWorkersRoutes } from "./admin-workers.routes";

export const adminRoutes = new Elysia({
	prefix: "/admin",
	tags: ["Admin"],
})
	.use(adminUsersRoutes)
	.use(adminWorkersRoutes)
	.use(adminSettingsRoutes)
	.use(adminAnnouncementRoutes)
	.use(adminSidecarsRoutes)
	.use(adminSystemRoutes)
	.use(adminStatusRoutes)
	.use(adminPluginRoutes)
	.use(adminMergeSplitRoutes)
	.use(adminLogsRoutes)
	.use(adminDatabaseRoutes)
	.use(adminTrickplayRoutes)
	.use(adminDownloadsRoutes)
	.use(adminCollectionsRoutes)
	.use(adminCurationRoutes)
	.use(adminApiKeysRoutes)
	.use(adminProfilePoliciesRoutes)
	.use(adminRegistrationInvitesRoutes)
	.use(adminLiveSessionsRoutes)
	.use(adminUpdateRoutes);
