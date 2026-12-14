import { SeasonByIdResponseSchema, SeasonFiltersSchema, SeasonSchema, SeasonSortingSchema } from "@reelvault/sdk/common";
import { createCatalogResourceRoutes } from "@/api/routes/v1/shared/create-catalog-resource.routes";
import { SeasonIdParams } from "@/api/schemas/common/route-params.schema";
import { episodesService } from "@/services/catalog/episodes.service";
import { seasonsService } from "@/services/catalog/seasons.service";
import { isRecord } from "@/utils/types/type.utils";

const SEASON_INCLUDES = ["episodes", "images"] as const;

function stringField(entity: unknown, key: string): string | undefined {
	if (!isRecord(entity)) return undefined;

	const value = entity[key];

	return typeof value === "string" ? value : undefined;
}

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
		detail:
			"Retrieve detailed information about a specific TV show season by its ID. The response is the season row by default; `fields` projects the row, and `include` adds its episodes (`episodes`, the first 20 with `hasMore`, exactly as the episodes route returns them) or its images (`images`). An unknown include value answers 400 `validation.invalid_include`.",
	},
	summaries: { list: "List TV show seasons", detail: "Read one TV show season" },
	operationIds: { list: "listSeasons", detail: "getSeason" },
	detailIncludes: {
		names: SEASON_INCLUDES,
		response: SeasonByIdResponseSchema,
		augment: async (entity, included) => {
			const fragment: Record<string, unknown> = {};
			const seasonId = stringField(entity, "id");

			if (included.has("episodes") && seasonId !== undefined) {
				const page = await episodesService.getAll({ seasonId, page: 1, limit: 20 });

				fragment.episodes = { data: page.data, hasMore: page.hasMore };
			}
			if (included.has("images") && seasonId !== undefined) {
				fragment.images = await seasonsService.getImages(seasonId);
			}

			return fragment;
		},
	},
});
