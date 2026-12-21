import { GenreFiltersSchema, GenreSchema, GenreSortingSchema } from "@reelvault/sdk/common";

import { createCatalogResourceRoutes } from "@/api/routes/v1/shared/create-catalog-resource.routes";
import { GenreIdParams } from "@/api/schemas/common/route-params.schema";
import { genresService } from "@/services/catalog/genres.service";

export const genreRoutes = createCatalogResourceRoutes({
	prefix: "/genres",
	tag: "Genres",
	name: "genre",
	service: genresService,
	entity: GenreSchema,
	filters: GenreFiltersSchema,
	sorting: GenreSortingSchema,
	params: GenreIdParams,
	cacheMaxAge: { list: 120, detail: 120 },
	descriptions: {
		list: "Retrieve a paginated list of all movie and TV show genres.",
		detail: "Retrieve information about a specific genre by its ID.",
	},
	summaries: { list: "List genres", detail: "Read one genre" },
	operationIds: { list: "listGenres", detail: "getGenre" },
});
