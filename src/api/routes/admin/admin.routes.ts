import { Elysia } from "elysia";
import { adminAnalyticsRoutes } from "./admin-analytics.routes";
import { adminAnnouncementRoutes } from "./admin-announcement.routes";
import { adminApiKeysRoutes } from "./admin-api-keys.routes";
import { adminBackupTargetsRoutes } from "./admin-backup-targets.routes";
import { adminCollectionsRoutes } from "./admin-collections.routes";
import { adminCurationRoutes } from "./admin-curation.routes";
import { adminDatabaseRoutes } from "./admin-database.routes";
import { adminDerivativesRoutes } from "./admin-derivatives.routes";
import { adminDiagnosticsRoutes } from "./admin-diagnostics.routes";
import { adminDownloadsRoutes } from "./admin-downloads.routes";
import { adminLiveSessionsRoutes } from "./admin-live-sessions.routes";
import { adminLogsRoutes } from "./admin-logs.routes";
import { adminMergeSplitRoutes } from "./admin-merge-split.routes";
import { adminNetworkRoutes } from "./admin-network.routes";
import { adminPluginRoutes } from "./admin-plugin.routes";
import { adminPreMajorRoutes } from "./admin-pre-major.routes";
import { adminProcessesRoutes } from "./admin-processes.routes";
import { adminProfilePoliciesRoutes } from "./admin-profile-policies.routes";
import { adminProgressTransferRoutes } from "./admin-progress-transfer.routes";
import { adminSettingsRoutes } from "./admin-settings.routes";
import { adminSidecarsRoutes } from "./admin-sidecars.routes";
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
	.use(adminPluginRoutes)
	.use(adminProgressTransferRoutes)
	.use(adminMergeSplitRoutes)
	.use(adminLogsRoutes)
	.use(adminDiagnosticsRoutes)
	.use(adminDatabaseRoutes)
	.use(adminBackupTargetsRoutes)
	.use(adminTrickplayRoutes)
	.use(adminDerivativesRoutes)
	.use(adminDownloadsRoutes)
	.use(adminCollectionsRoutes)
	.use(adminCurationRoutes)
	.use(adminAnalyticsRoutes)
	.use(adminApiKeysRoutes)
	.use(adminProfilePoliciesRoutes)
	.use(adminNetworkRoutes)
	.use(adminPreMajorRoutes)
	.use(adminLiveSessionsRoutes)
	.use(adminProcessesRoutes)
	.use(adminUpdateRoutes);
