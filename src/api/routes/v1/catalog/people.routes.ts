import { PersonByIdResponseSchema, PersonFiltersSchema, PersonSortingSchema, PersonWithRelationsSchema } from "@reelvault/sdk/common";
import { createRefreshableCatalogResourceRoutes } from "@/api/routes/v1/shared/create-catalog-resource.routes";
import { PersonIdParams } from "@/api/schemas/common/route-params.schema";
import { peopleService } from "@/services/catalog/people.service";
import { isRecord } from "@/utils/types/type.utils";

const PEOPLE_INCLUDES = ["image"] as const;

function augmentPersonImage(entity: unknown, included: ReadonlySet<string>): Promise<Record<string, unknown>> {
	const fragment: Record<string, unknown> = {};
	if (included.has("image") && isRecord(entity) && "image" in entity) {
		fragment.image = entity.image;
	}

	return Promise.resolve(fragment);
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
			refresh: "Refresh person details and download profile image if missing.",
			refreshImage: "Force download and replace person profile image.",
			refreshMany: "Refresh up to 50 people in turn. Each id reports its own outcome, so one failure does not stop the others.",
		},
	},
});
