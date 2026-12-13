import {
	EpisodeByIdResponseSchema,
	EpisodeFiltersSchema,
	EpisodeSortingSchema,
	type EpisodeState,
	EpisodeWithRelationsSchema,
} from "@reelvault/sdk/common";
import { createRefreshableCatalogResourceRoutes } from "@/api/routes/v1/shared/create-catalog-resource.routes";
import { EpisodeIdParams } from "@/api/schemas/common/route-params.schema";
import { metadataActions, type PlayableFile } from "@/services/auth/permissions/resource-actions.service";
import { episodesService } from "@/services/catalog/episodes.service";
import { playbackProgressService } from "@/services/playback/progress/playback-progress.service";
import { isRecord } from "@/utils/types/type.utils";

const EPISODE_INCLUDES = ["state", "mediaFiles", "images", "actions"] as const;

function stringField(entity: unknown, key: string): string | undefined {
	if (!isRecord(entity)) return undefined;

	const value = entity[key];

	return typeof value === "string" ? value : undefined;
}

function playableFilesOf(entity: unknown): PlayableFile[] {
	if (!(isRecord(entity) && Array.isArray(entity.mediaFiles))) return [];

	const files: PlayableFile[] = [];
	for (const file of entity.mediaFiles) {
		if (!isRecord(file)) continue;
		files.push({ isEnabled: typeof file.isEnabled === "boolean" ? file.isEnabled : undefined });
	}

	return files;
}

/**
 * The active profile's watch state of the episode, from the one-episode
 * progress read: the per-episode status the whole-title read computes from
 * the episode's media files, with the percent only an in-progress episode
 * carries, like a title's state.
 */
async function episodeState(entity: unknown, profileId: string | undefined): Promise<EpisodeState> {
	const unwatched: EpisodeState = { status: "unwatched", progressPercent: null };
	if (profileId === undefined) return unwatched;

	const episodeId = stringField(entity, "id");
	const seasonId = stringField(entity, "seasonId");
	if (episodeId === undefined || seasonId === undefined) return unwatched;

	return await playbackProgressService.getEpisodeState(episodeId, seasonId, profileId);
}

export const episodesRoutes = createRefreshableCatalogResourceRoutes({
	prefix: "/episodes",
	tag: "Episodes",
	name: "episode",
	service: episodesService,
	entity: EpisodeWithRelationsSchema,
	filters: EpisodeFiltersSchema,
	sorting: EpisodeSortingSchema,
	params: EpisodeIdParams,
	cacheMaxAge: { list: 60, detail: 120 },
	descriptions: {
		list: "Retrieve a paginated list of episodes, optionally filtered by seasonId.",
		detail:
			"Retrieve detailed information about a specific episode by its ID. The response is the episode row by default; `fields` projects the row, and `include` adds its media files (`mediaFiles`), its artwork (`images`), the active profile's watch state (`state`) or the actions the caller may run (`actions`). An unknown include value answers 400 `validation.invalid_include`.",
	},
	detailIncludes: {
		names: EPISODE_INCLUDES,
		prune: ["mediaFiles"],
		response: EpisodeByIdResponseSchema,
		augment: async (entity, included, context) => {
			const fragment: Record<string, unknown> = {};
			if (included.has("mediaFiles") && isRecord(entity) && Array.isArray(entity.mediaFiles)) {
				fragment.mediaFiles = entity.mediaFiles;
			}
			const episodeId = isRecord(entity) && typeof entity.id === "string" ? entity.id : undefined;
			if (included.has("images") && episodeId !== undefined) {
				fragment.images = await episodesService.getImages(episodeId);
			}
			if (included.has("state")) {
				fragment.state = await episodeState(entity, context.profileId);
			}
			if (included.has("actions")) {
				fragment.actions = metadataActions({ ...context.actionContext, mediaFiles: playableFilesOf(entity) });
			}

			return fragment;
		},
	},
	refresh: {
		refresh: (id) => episodesService.refresh(id),
		refreshImage: (id) => episodesService.refreshImage(id),
		refreshMany: (ids) => episodesService.refreshMany(ids),
		descriptions: {
			refresh: "Refresh an episode: `scope: all` refreshes the record and its artwork, `scope: images` only the artwork.",
			refreshMany: "Refresh up to 50 episodes in turn. Each id reports its own outcome, so one failure does not stop the others.",
		},
	},
});
