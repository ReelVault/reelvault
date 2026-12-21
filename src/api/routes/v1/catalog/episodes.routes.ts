import {
	EPISODE_INCLUDES,
	EpisodeByIdResponseSchema,
	EpisodeFiltersSchema,
	EpisodeSortingSchema,
	type EpisodeState,
	EpisodeWithRelationsSchema,
} from "@reelvault/sdk/common";

import { createRefreshableCatalogResourceRoutes, type DetailIncludeContext } from "@/api/routes/v1/shared/create-catalog-resource.routes";
import { EpisodeIdParams } from "@/api/schemas/common/route-params.schema";
import { metadataActions, type PlayableFile } from "@/services/auth/permissions/resource-actions.service";
import { episodesService } from "@/services/catalog/episodes.service";
import { getEpisodeStates } from "@/services/playback/progress/episode-states.reader";
import { playbackProgressService } from "@/services/playback/progress/playback-progress.service";
import { isRecord } from "@/utils/types/type.utils";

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

/** The by-id and list fragments; the list pre-fills images and state in one batch, so this computes only what is missing. */
async function augmentEpisode(
	entity: unknown,
	included: ReadonlySet<string>,
	context: DetailIncludeContext,
): Promise<Record<string, unknown>> {
	const fragment: Record<string, unknown> = {};
	if (included.has("mediaFiles") && isRecord(entity) && Array.isArray(entity.mediaFiles)) {
		fragment.mediaFiles = entity.mediaFiles;
	}
	const episodeId = isRecord(entity) && typeof entity.id === "string" ? entity.id : undefined;
	if (included.has("images") && episodeId !== undefined && !(isRecord(entity) && entity.images !== undefined)) {
		// A projected row may have dropped imageId; undefined then means "read it in getImages".
		const imageId = isRecord(entity) && (entity.imageId === null || typeof entity.imageId === "string") ? entity.imageId : undefined;
		fragment.images = await episodesService.getImages(episodeId, imageId);
	}
	if (included.has("state") && !(isRecord(entity) && entity.state !== undefined)) {
		fragment.state = await episodeState(entity, context.profileId);
	}
	if (included.has("actions")) {
		fragment.actions = metadataActions({ ...context.actionContext, mediaFiles: playableFilesOf(entity) });
	}

	return fragment;
}

/** One batch read for a page: every row's artwork and every episode's watch state. */
async function batchEpisodeFragments(
	rows: ReadonlyArray<Record<string, unknown>>,
	included: ReadonlySet<string>,
	context: DetailIncludeContext,
): Promise<Map<string, Record<string, unknown>>> {
	const fragments = new Map<string, Record<string, unknown>>();
	const merge = (id: string, fragment: Record<string, unknown>) => fragments.set(id, { ...fragments.get(id), ...fragment });
	const ids = rows.flatMap((row) => (typeof row.id === "string" ? [row.id] : []));

	if (included.has("images")) {
		for (const [id, images] of await episodesService.getImagesMany(ids)) merge(id, { images });
	}
	if (included.has("state") && context.profileId !== undefined) {
		const items = rows.flatMap((row) =>
			typeof row.id === "string" && typeof row.seasonId === "string" ? [{ episodeId: row.id, seasonId: row.seasonId }] : [],
		);
		for (const [id, state] of await getEpisodeStates(items, context.profileId)) merge(id, { state });
	}

	return fragments;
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
		list: "Retrieve a paginated list of episodes, optionally filtered by seasonId or metadataId. On a series-scoped list in the default order (no sortBy, or sortBy=episodeNumber ascending), rows follow the active profile's episode order and specials policy, with aired order and specials listed when no profile is selected; explicit alternate sorts keep the plain column order.",
		detail:
			"Retrieve detailed information about a specific episode by its ID. The response is the episode row by default; `fields` projects the row, and `include` adds its media files (`mediaFiles`), its artwork (`images`), the active profile's watch state (`state`) or the actions the caller may run (`actions`). An unknown include value answers 400 `validation.invalid_include`.",
	},
	summaries: { list: "List episodes", detail: "Read one episode" },
	operationIds: { list: "listEpisodes", detail: "getEpisode" },
	detailIncludes: {
		names: EPISODE_INCLUDES,
		prune: ["mediaFiles"],
		response: EpisodeByIdResponseSchema,
		augment: augmentEpisode,
	},
	listIncludes: {
		names: EPISODE_INCLUDES,
		prune: ["mediaFiles"],
		response: EpisodeByIdResponseSchema,
		batchAugment: batchEpisodeFragments,
		augment: augmentEpisode,
	},
	refresh: {
		refresh: (id) => episodesService.refresh(id),
		refreshImage: (id) => episodesService.refreshImage(id),
		refreshMany: (ids) => episodesService.refreshMany(ids),
		descriptions: {
			refresh: "Refresh an episode: `scope: all` refreshes the record and its artwork, `scope: images` only the artwork.",
			refreshMany: "Refresh up to 50 episodes in turn. Each id reports its own outcome, so one failure does not stop the others.",
		},
		summaries: { refresh: "Refresh an episode", refreshMany: "Refresh many episodes" },
		operationIds: { refresh: "refreshEpisode", refreshMany: "bulkRefreshEpisodes" },
	},
});
