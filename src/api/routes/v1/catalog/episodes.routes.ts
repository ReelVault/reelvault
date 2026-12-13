import {
	EpisodeByIdResponseSchema,
	EpisodeFiltersSchema,
	EpisodeSortingSchema,
	type EpisodeState,
	EpisodeWithRelationsSchema,
} from "@reelvault/sdk/common";
import { createRefreshableCatalogResourceRoutes } from "@/api/routes/v1/shared/create-catalog-resource.routes";
import { EpisodeIdParams } from "@/api/schemas/common/route-params.schema";
import { computeProgressPercent } from "@/modules/streaming/utils/playback-position.utils";
import { metadataActions, type PlayableFile } from "@/services/auth/permissions/resource-actions.service";
import { episodesService } from "@/services/catalog/episodes.service";
import { seasonsService } from "@/services/catalog/seasons.service";
import { playbackProgressService } from "@/services/playback/progress/playback-progress.service";
import { isRecord } from "@/utils/types/type.utils";

const EPISODE_INCLUDES = ["state", "mediaFiles", "actions"] as const;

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
 * The active profile's watch state of the episode: the per-episode status the
 * playback progress read already computes from the episode's media files
 * (`getPlaybackItemStatus` inside), with the percent only an in-progress
 * episode carries, like a title's state.
 */
async function episodeState(entity: unknown, profileId: string | undefined): Promise<EpisodeState> {
	const unwatched: EpisodeState = { status: "unwatched", progressPercent: null };
	if (profileId === undefined) return unwatched;

	const episodeId = stringField(entity, "id");
	const seasonId = stringField(entity, "seasonId");
	if (episodeId === undefined || seasonId === undefined) return unwatched;

	// awaits: sequential — the season gives the metadata id the progress read needs
	const season = await seasonsService.getById(seasonId);
	const progress = await playbackProgressService.getPlaybackProgress(season.metadataId, profileId);
	const item = progress.episodes[episodeId];
	if (item?.status !== "in_progress" || item.progress === null) {
		return { status: item?.status ?? "unwatched", progressPercent: null };
	}

	const progressPercent = item.progress.duration > 0 ? computeProgressPercent(item.progress.position, item.progress.duration) : null;

	return { status: item.status, progressPercent };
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
			"Retrieve detailed information about a specific episode by its ID. The response is the episode row by default; `fields` projects the row, and `include` adds its media files (`mediaFiles`), the active profile's watch state (`state`) or the actions the caller may run (`actions`). An unknown include value answers 400 `validation.invalid_include`.",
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
			refresh: "Refresh episode metadata and download thumbnail if missing.",
			refreshImage: "Force download and replace episode thumbnail.",
			refreshMany: "Refresh up to 50 episodes in turn. Each id reports its own outcome, so one failure does not stop the others.",
		},
	},
});
