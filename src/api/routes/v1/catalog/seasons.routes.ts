import {
	SEASON_INCLUDES,
	SEASON_LIST_INCLUDES,
	SeasonByIdResponseSchema,
	SeasonFiltersSchema,
	SeasonListItemSchema,
	SeasonSchema,
	SeasonSortingSchema,
} from "@reelvault/sdk/common";

import { createCatalogResourceRoutes, type DetailIncludeContext } from "@/api/routes/v1/shared/create-catalog-resource.routes";
import { SeasonIdParams } from "@/api/schemas/common/route-params.schema";
import { episodesService } from "@/services/catalog/episodes.service";
import { seasonsService } from "@/services/catalog/seasons.service";
import { getSeasonProgresses } from "@/services/playback/progress/season-progress.reader";
import { isRecord } from "@/utils/types/type.utils";

function stringField(entity: unknown, key: string): string | undefined {
	if (!isRecord(entity)) return undefined;

	const value = entity[key];

	return typeof value === "string" ? value : undefined;
}

/** The progress fragment of a whole page: one batch read for every row's season. */
async function batchSeasonProgress(
	rows: ReadonlyArray<Record<string, unknown>>,
	included: ReadonlySet<string>,
	context: DetailIncludeContext,
): Promise<Map<string, Record<string, unknown>>> {
	const fragments = new Map<string, Record<string, unknown>>();
	if (!included.has("progress")) return fragments;

	const ids: string[] = [];
	const metadataIds = new Map<string, string>();
	for (const row of rows) {
		if (typeof row.id !== "string") continue;

		ids.push(row.id);
		if (typeof row.metadataId === "string") metadataIds.set(row.id, row.metadataId);
	}
	for (const [id, progress] of await getSeasonProgresses(ids, context.profileId, metadataIds)) {
		fragments.set(id, { progress });
	}

	return fragments;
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
		list: "Retrieve a paginated list of TV show seasons. Each row is the season row by default; `include` adds the active profile's watch progress (`progress`: the season's watched and total countable episodes, with `percent` null when none). An unknown include value answers 400 `validation.invalid_include`.",
		detail:
			"Retrieve detailed information about a specific TV show season by its ID. The response is the season row by default; `fields` projects the row, and `include` adds its episodes (`episodes`, the first 20 with `hasMore`, in the active profile's effective order with its specials policy applied, exactly as the episodes route returns them), its images (`images`) or the active profile's watch progress (`progress`). An unknown include value answers 400 `validation.invalid_include`.",
	},
	summaries: { list: "List TV show seasons", detail: "Read one TV show season" },
	operationIds: { list: "listSeasons", detail: "getSeason" },
	detailIncludes: {
		names: SEASON_INCLUDES,
		response: SeasonByIdResponseSchema,
		augment: async (entity, included, context) => {
			const fragment: Record<string, unknown> = {};
			const seasonId = stringField(entity, "id");

			if (included.has("episodes") && seasonId !== undefined) {
				const page = await episodesService.getAll({ seasonId, page: 1, limit: 20 }, undefined, context.profileId);

				fragment.episodes = { data: page.data, hasMore: page.hasMore };
			}
			if (included.has("images") && seasonId !== undefined) {
				// A projected row may have dropped imageId; undefined then means "read it in getImages".
				const imageId = isRecord(entity) && (entity.imageId === null || typeof entity.imageId === "string") ? entity.imageId : undefined;
				fragment.images = await seasonsService.getImages(seasonId, imageId);
			}
			if (included.has("progress") && seasonId !== undefined) {
				// A projected row may have dropped metadataId; undefined then means "read the season in the progress check".
				const metadataId = stringField(entity, "metadataId");
				const progress = (
					await getSeasonProgresses([seasonId], context.profileId, metadataId === undefined ? undefined : new Map([[seasonId, metadataId]]))
				).get(seasonId);
				if (progress) fragment.progress = progress;
			}

			return fragment;
		},
	},
	listIncludes: {
		names: SEASON_LIST_INCLUDES,
		response: SeasonListItemSchema,
		batchAugment: batchSeasonProgress,
	},
});
