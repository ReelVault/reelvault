import {
	CollectionByIdResponseSchema,
	CollectionFiltersSchema,
	CollectionSortingSchema,
	type CollectionWithRelations,
	CollectionWithRelationsSchema,
	SuccessResponseSchema,
	UpdateCollectionOrderSchema,
	UpdateCollectionSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { createCatalogResourceRoutes } from "@/api/routes/v1/shared/create-catalog-resource.routes";
import { FieldsSchema, projectedResponseSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { CollectionIdParams } from "@/api/schemas/common/route-params.schema";
import { actorContext } from "@/api/utils/audit-context.utils";
import { collectionActions } from "@/services/auth/permissions/resource-actions.service";
import { collectionsService } from "@/services/catalog/collections.service";
import { isRecord } from "@/utils/types/type.utils";

const COLLECTION_INCLUDES = ["actions", "images", "providers", "metadataCount"] as const;

function stringField(entity: unknown, key: string): string | undefined {
	if (!isRecord(entity)) return undefined;

	const value = entity[key];

	return typeof value === "string" ? value : undefined;
}

/** The entity's poster previews, or undefined when the projection did not carry every image id (the augment then re-reads previews). */
function posterImagesOf(entity: unknown): Array<{ imageId: string }> | undefined {
	if (!isRecord(entity)) return undefined;

	const posters = entity.posterImages;
	if (!Array.isArray(posters)) return undefined;

	const images: Array<{ imageId: string }> = [];
	for (const poster of posters) {
		if (!isRecord(poster) || typeof poster.imageId !== "string") return undefined;
		images.push({ imageId: poster.imageId });
	}

	return images;
}

export const collectionRoutes = createCatalogResourceRoutes({
	prefix: "/collections",
	tag: "Collections",
	name: "collection",
	service: collectionsService,
	entity: CollectionWithRelationsSchema,
	filters: CollectionFiltersSchema,
	sorting: CollectionSortingSchema,
	// Kept inline (instead of the shared CollectionIdParams) to preserve the
	// exact OpenAPI param schema this route has always emitted.
	params: t.Object({
		collectionId: t.String(),
	}),
	cacheMaxAge: { list: 120, detail: 120 },
	descriptions: {
		list: "Retrieve a paginated list of collections. By default, collections with fewer than two metadata items are excluded.",
		detail:
			"Retrieve detailed information about a specific collection by its ID. The response is the collection row by default; `fields` projects the row, and `include` adds the actions the caller may run (`actions`) or its images (`images`). An unknown include value answers 400 `validation.invalid_include`.",
	},
	summaries: { list: "List collections", detail: "Read one collection" },
	operationIds: { list: "listCollections", detail: "getCollection" },
	detailIncludes: {
		names: COLLECTION_INCLUDES,
		prune: ["providers", "metadataCount", "posterImages", "actions"],
		response: CollectionByIdResponseSchema,
		augment: async (entity, included, context) => {
			const fragment: Record<string, unknown> = {};

			if (included.has("actions")) {
				fragment.actions = collectionActions(context.actionContext);
			}
			if (included.has("images")) {
				const collectionId = stringField(entity, "id");

				if (collectionId !== undefined) {
					fragment.images = await collectionsService.getImages(collectionId, posterImagesOf(entity));
				}
			}

			return fragment;
		},
	},
})
	.patch(
		"/:collectionId",
		async ({ params, body, query, user, request }) =>
			await collectionsService.update(params.collectionId, body, query, actorContext({ user, request })),
		{
			adminOnly: true,
			rateLimit: routeLimit("collections-update", 30),
			params: CollectionIdParams,
			body: UpdateCollectionSchema,
			query: FieldsSchema,
			// Unsafe: Elysia's schema resolution collapses the SDK's map-built provider entity-type union to never.
			response: {
				...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND,
				200: t.Unsafe<CollectionWithRelations>(projectedResponseSchema(CollectionWithRelationsSchema)),
			},
			detail: {
				operationId: "updateCollection",
				summary: "Update a collection's display name or ordering mode",
				description: "Update a collection's display name or ordering mode.",
			},
		},
	)
	.put(
		"/:collectionId/order",
		async ({ params, body, user, request }) =>
			await collectionsService.updateManualOrder(params.collectionId, body.metadataIds, actorContext({ user, request })),
		{
			adminOnly: true,
			rateLimit: routeLimit("collections-order", 30),
			params: CollectionIdParams,
			body: UpdateCollectionOrderSchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: SuccessResponseSchema },
			detail: {
				operationId: "putCollectionOrder",
				summary: "Persist a manually configured order of metadata items within a collection",
				description: "Persist a manually configured order of metadata items within a collection.",
			},
		},
	);
