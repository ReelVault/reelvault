import { PersonByIdResponseSchema, PersonFiltersSchema, PersonSortingSchema, PersonWithRelationsSchema } from "@reelvault/sdk/common";
import { createRefreshableCatalogResourceRoutes } from "@/api/routes/v1/shared/create-catalog-resource.routes";
import { PersonIdParams } from "@/api/schemas/common/route-params.schema";
import { peopleService } from "@/services/catalog/people.service";

const PEOPLE_INCLUDES = ["image"] as const;

/**
 * The image already rides on the entity, and the prune step keeps it exactly
 * when `include=image` was asked for — the fragment adds nothing.
 */
function augmentPersonImage(): Record<string, unknown> {
	return {};
}

export const peopleRoutes = createRefreshableCatalogResourceRoutes({
	prefix: "/people",
	tag: "People",
	name: "person",
	service: peopleService,
	entity: PersonWithRelationsSchema,
	filters: PersonFiltersSchema,
	sorting: PersonSortingSchema,
	params: PersonIdParams,
	cacheMaxAge: { list: 60, detail: 120 },
	descriptions: {
		list: "Retrieve a paginated list of people (cast and crew members). Each row is the person row by default; `fields` projects the row, and `include` adds the person's image (`image`). An unknown include value answers 400 `validation.invalid_include`.",
		detail:
			"Retrieve detailed information about a specific person by their ID. The response is the person row by default; `fields` projects the row, and `include` adds the person's image (`image`). An unknown include value answers 400 `validation.invalid_include`.",
	},
	summaries: { list: "List people", detail: "Read one person" },
	operationIds: { list: "listPeople", detail: "getPerson" },
	detailIncludes: {
		names: PEOPLE_INCLUDES,
		prune: ["image"],
		response: PersonByIdResponseSchema,
		augment: augmentPersonImage,
	},
	listIncludes: {
		names: PEOPLE_INCLUDES,
		prune: ["image"],
		response: PersonByIdResponseSchema,
		augment: augmentPersonImage,
	},
	refresh: {
		refresh: (id) => peopleService.refresh(id),
		refreshImage: (id) => peopleService.refreshImage(id),
		refreshMany: (ids) => peopleService.refreshMany(ids),
		descriptions: {
			refresh: "Refresh a person: `scope: all` refreshes the record and its artwork, `scope: images` only the artwork.",
			refreshMany: "Refresh up to 50 people in turn. Each id reports its own outcome, so one failure does not stop the others.",
		},
		summaries: { refresh: "Refresh a person", refreshMany: "Refresh many people" },
		operationIds: { refresh: "refreshPerson", refreshMany: "bulkRefreshPeople" },
	},
});
