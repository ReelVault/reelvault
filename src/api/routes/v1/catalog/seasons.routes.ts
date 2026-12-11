import { SeasonFiltersSchema, SeasonSchema, SeasonSortingSchema } from "@reelvault/sdk/common";
import { createCatalogResourceRoutes } from "@/api/routes/v1/shared/create-catalog-resource.routes";
import { SeasonIdParams } from "@/api/schemas/common/route-params.schema";
import { seasonsService } from "@/services/catalog/seasons.service";

export const seasonsRoutes = createCatalogResourceRoutes({
	prefix: "/seasons",
	tag: "Seasons",
	name: "season",
	service: seasonsService,
	entity: SeasonSchema,
	filters: SeasonFiltersSchema,
	sorting: SeasonSortingSchema,
	params: SeasonIdParams,
	cacheMaxAge: { list: 60, detail: 120 },
	descriptions: {
		list: "Retrieve a paginated list of TV show seasons.",
		detail: "Retrieve detailed information about a specific TV show season by its ID.",
	},
});
