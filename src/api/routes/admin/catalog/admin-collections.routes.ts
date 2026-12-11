import {
	CollectionWithRelationsSchema,
	ProjectedResponseSchema,
	SuccessResponseSchema,
	UpdateCollectionOrderSchema,
	UpdateCollectionSchema,
} from "@reelvault/sdk/common";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { CollectionIdParams } from "@/api/schemas/common/route-params.schema";
import { collectionsService } from "@/services/catalog/collections.service";

export const adminCollectionsRoutes = adminShell()
	.model({
		"admin.collection": ProjectedResponseSchema(CollectionWithRelationsSchema),
		"admin.updateCollection": UpdateCollectionSchema,
		"admin.updateCollectionOrder": UpdateCollectionOrderSchema,
	})
	.patch(
		"/collections/:collectionId",
		async ({ params, body, query, actor }) => await collectionsService.update(params.collectionId, body, query, actor),
		{
			rateLimit: routeLimit("admin-collections-update", 30),
			params: CollectionIdParams,
			body: "admin.updateCollection",
			query: "fields.schema",
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "admin.collection" },
			detail: { description: "Update a collection's display name or ordering mode." },
		},
	)
	.put(
		"/collections/:collectionId/order",
		async ({ params, body, actor }) => await collectionsService.updateManualOrder(params.collectionId, body.metadataIds, actor),
		{
			rateLimit: routeLimit("admin-collections-order", 30),
			params: CollectionIdParams,
			body: "admin.updateCollectionOrder",
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: SuccessResponseSchema },
			detail: { description: "Persist a manually configured order of metadata items within a collection." },
		},
	);
