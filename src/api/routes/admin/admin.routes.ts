import { Elysia } from "elysia";
import { adminApiKeysRoutes } from "@/api/routes/admin/access/admin-api-keys.routes";
import { adminProfilePoliciesRoutes } from "@/api/routes/admin/access/admin-profile-policies.routes";
import { adminCollectionsRoutes } from "@/api/routes/admin/catalog/admin-collections.routes";
import { adminCurationRoutes } from "@/api/routes/admin/catalog/admin-curation.routes";
import { adminMergeSplitRoutes } from "@/api/routes/admin/catalog/admin-merge-split.routes";
import { adminTrickplayRoutes } from "@/api/routes/admin/catalog/admin-trickplay.routes";
import { adminDatabaseRoutes } from "@/api/routes/admin/database/admin-database.routes";
import { adminDownloadsRoutes } from "@/api/routes/admin/downloads/admin-downloads.routes";
import { adminPluginRoutes } from "@/api/routes/admin/plugins/admin-plugin.routes";
import { adminAnnouncementRoutes } from "@/api/routes/admin/settings/admin-announcement.routes";
import { adminSettingsRoutes } from "@/api/routes/admin/settings/admin-settings.routes";
import { adminSidecarsRoutes } from "@/api/routes/admin/sidecars/admin-sidecars.routes";
import { adminLiveSessionsRoutes } from "@/api/routes/admin/system/admin-live-sessions.routes";
import { adminLogsRoutes } from "@/api/routes/admin/system/admin-logs.routes";
import { adminStatusRoutes } from "@/api/routes/admin/system/admin-status.routes";
import { adminSystemRoutes } from "@/api/routes/admin/system/admin-system.routes";
import { adminUpdateRoutes } from "@/api/routes/admin/system/admin-update.routes";
import { adminWorkersRoutes } from "@/api/routes/admin/system/admin-workers.routes";
import { adminRegistrationInvitesRoutes } from "@/api/routes/admin/users/admin-registration-invites.routes";
import { adminUsersRoutes } from "@/api/routes/admin/users/admin-users.routes";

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
