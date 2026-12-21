import { OperationQueuedResponseSchema } from "@reelvault/sdk/common";

import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { metadataService } from "@/services/catalog/metadata/metadata.service";

export const adminMetadataRoutes = adminShell().delete(
	"/metadata/orphans",
	async ({ status, actor }) => {
		const queued = await metadataService.deleteOrphans(actor);

		return status(202, { success: true, operationId: queued.operationId, status: "pending" });
	},
	{
		rateLimit: routeLimit("admin-metadata-orphans-delete", 10),
		response: {
			...ROUTE_ERRORS.ADMIN,
			202: OperationQueuedResponseSchema,
		},
		detail: {
			operationId: "deleteAdminMetadataOrphans",
			summary: "Queue a sweep that removes orphan metadata records without linked media files",
			description: "Queue a sweep that removes orphan metadata records without linked media files.",
		},
	},
);
