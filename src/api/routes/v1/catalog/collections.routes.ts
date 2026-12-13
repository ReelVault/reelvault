import {
	CollectionByIdResponseSchema,
	CollectionFiltersSchema,
	CollectionSortingSchema,
	CollectionWithRelationsSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";
import { createCatalogResourceRoutes } from "@/api/routes/v1/shared/create-catalog-resource.routes";
import { collectionActions } from "@/services/auth/permissions/resource-actions.service";
import { collectionsService } from "@/services/catalog/collections.service";
import { isRecord } from "@/utils/types/type.utils";

const COLLECTION_INCLUDES = ["actions", "images"] as const;

function stringField(entity: unknown, key: string): string | undefined {
	if (!isRecord(entity)) return undefined;

	const value = entity[key];

	return typeof value === "string" ? value : undefined;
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
					fragment.images = await collectionsService.getImages(collectionId);
				}
			}

			return fragment;
		},
	},
});
