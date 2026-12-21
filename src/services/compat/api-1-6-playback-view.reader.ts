import { selectCompatibleProgress } from "@reelvault/sdk/common/playback-progress.utils";

import { serverConfig } from "@/config/server/server.config";
import type { PublicMediaChapter } from "@/integrations/drizzle-orm/utils/media-chapter.mapper";
import { decideSegments, type SegmentDecision, type SegmentModes } from "@/modules/streaming/decisions/segment-decision.resolver";
import { type PublicSubtitle, toPublicSubtitle } from "@/modules/subtitles/core/subtitle.mapper";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import type { LocalMediaFileWithRelation } from "@/repositories/media/media-files.utils";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { mediaFileActions, type ResourceActionContext, withActions } from "@/services/auth/permissions/resource-actions.service";
import { mediaService } from "@/services/media/media-files/media-files.service";
import { subtitleDelayService } from "@/services/playback/preferences/subtitle-delay.service";
import { playbackProgressService } from "@/services/playback/progress/playback-progress.service";
import { assertFound, assertProfileId } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely, type SafeExecuteContext } from "@/utils/safe-execute/safe-execute.utils";

import type { Api16PlaybackViewResponse, Api16PlaybackViewSection } from "./api-1-6-playback-view.schema";
import { resolveEffectivePlaybackPreferences } from "./api-1-6-playback-view.utils";

const playbackViewLog: SafeExecuteContext = { serviceName: "PlaybackViewService", logger: createLogger("PlaybackViewService") };

/**
 * The 1.6 playback view plus the server-only subtitle flags. The core
 * (`mediaFile`, `metadata`, `effectivePreferences`) is always present; every
 * opt-in section is present only when the caller included it.
 */
export type Api16PlaybackViewWithChapters = Omit<
	Api16PlaybackViewResponse,
	"subtitles" | "subtitleDelayMs" | "chapters" | "segments" | "segmentModes"
> & {
	/** The probed subtitle flags are server-only extensions of the published subtitle contract. */
	subtitles?: PublicSubtitle[] | undefined;
	/** Effective subtitle shift in milliseconds for the active profile. */
	subtitleDelayMs?: number | undefined;
	/** Absent when the file has no container chapters. */
	chapters?: PublicMediaChapter[] | undefined;
	segments?: SegmentDecision[] | undefined;
	segmentModes?: SegmentModes | undefined;
};

function wantsSection(include: ReadonlySet<Api16PlaybackViewSection> | undefined, section: Api16PlaybackViewSection): boolean {
	return include?.has(section) ?? false;
}

/** The frozen 1.6 episode row omits the 1.7 preferred-file field. */
function withoutPreferredMediaFile<T extends { preferredMediaFileId?: unknown }>(episode: T): Omit<T, "preferredMediaFileId"> {
	const { preferredMediaFileId: _preferred, ...legacy } = episode;

	return legacy;
}

/** The frozen 1.6 metadata row predates the 1.7 folder-first ordering column; an internal column never reaches a 1.6 client. */
function withoutFolderPath<T extends object>(row: T): T {
	const legacy = { ...row };
	Reflect.deleteProperty(legacy, "folderPath");

	return legacy;
}

/** The progress overview, read only when `progress` or `nextEpisode` was asked for. */
async function loadPlaybackOverview(
	wanted: boolean,
	metadataId: string,
	profileId: string | undefined,
	episode: { id: string; seasonId: string } | undefined,
) {
	if (!wanted) return null;

	return await playbackProgressService
		.getPlaybackOverview(metadataId, profileId, episode ? { id: episode.id, seasonId: episode.seasonId } : undefined)
		.catch(() => null);
}

/** The saved subtitle shift, read only when `subtitleDelayMs` was asked for. The file row is already loaded, so its title id is threaded instead of re-read. */
async function loadSubtitleDelay(wanted: boolean, mediaFileId: string, metadataId: string, profileId: string | undefined) {
	if (!wanted) return null;

	return await subtitleDelayService.getForFile(mediaFileId, profileId, metadataId);
}

/**
 * The 1.6 nested library relation: the public core of the library (the same
 * fields every signed-in 1.7 client may read), never its administrator
 * configuration. The media relation already carries id, name, type and the
 * timestamps; the listing fields come from one indexed library read.
 */
async function legacyLibrary(relation: LocalMediaFileWithRelation["library"]): Promise<Api16PlaybackViewResponse["mediaFile"]["library"]> {
	const library = await librariesRepository.findById({ primaryId: relation.id, skipPaths: true, skipStats: true });

	return {
		id: relation.id,
		name: relation.name,
		type: relation.type,
		sortOrder: library?.sortOrder ?? 0,
		imageId: library?.imageId ?? null,
		icon: library?.icon ?? null,
		createdAt: relation.createdAt,
		updatedAt: relation.updatedAt,
	};
}

/** The computed values behind the opt-in sections, before the `include` filter is applied. */
interface PlaybackViewSectionValues {
	episode: NonNullable<Api16PlaybackViewResponse["episode"]> | null;
	markers: NonNullable<Api16PlaybackViewResponse["markers"]>;
	subtitles: PublicSubtitle[];
	progress: NonNullable<Api16PlaybackViewResponse["progress"]> | null;
	nextEpisode: NonNullable<Api16PlaybackViewResponse["nextEpisode"]> | null;
	chapters: PublicMediaChapter[];
	segments: SegmentDecision[] | undefined;
	segmentModes: SegmentModes | undefined;
	subtitleDelayMs: number | undefined;
}

/** The `include`d sections of the values; the core is added by the caller. */
function includedSections(
	include: ReadonlySet<Api16PlaybackViewSection> | undefined,
	values: PlaybackViewSectionValues,
): Omit<Api16PlaybackViewWithChapters, "mediaFile" | "metadata" | "effectivePreferences" | "actions"> {
	return {
		...(wantsSection(include, "episode") ? { episode: values.episode } : {}),
		...(wantsSection(include, "markers") ? { markers: values.markers } : {}),
		...(wantsSection(include, "subtitles") ? { subtitles: values.subtitles } : {}),
		...(wantsSection(include, "progress") ? { progress: values.progress } : {}),
		...(wantsSection(include, "nextEpisode") ? { nextEpisode: values.nextEpisode } : {}),
		...(wantsSection(include, "chapters") && values.chapters.length > 0 ? { chapters: values.chapters } : {}),
		...(wantsSection(include, "segments") && values.segments ? { segments: values.segments } : {}),
		...(wantsSection(include, "segmentModes") && values.segmentModes ? { segmentModes: values.segmentModes } : {}),
		...(wantsSection(include, "subtitleDelayMs") && values.subtitleDelayMs !== undefined
			? { subtitleDelayMs: values.subtitleDelayMs }
			: {}),
	};
}

/** The compat route's entry point: the frozen 1.6 playback view, composed from the current services. */
export async function getApi16PlaybackView(
	mediaFileId: string,
	profileId?: string,
	actionContext?: ResourceActionContext,
	include?: ReadonlySet<Api16PlaybackViewSection>,
): Promise<Api16PlaybackViewWithChapters> {
	return await runSafely(playbackViewLog, "getPlaybackView", async () => {
		assertProfileId(profileId);
		// One statement carries the file, its relation graph, its markers, the
		// root metadata row and (for episode files) the episode with its media
		// files — the detail-page relation load (10 queries) would be pure waste.
		// The core needs the file and the metadata row, so the statement always
		// runs; sections it also carries are filtered out when not requested.
		const { mediaFile, metadata, episode, markers, chapters } = await mediaService.getPlaybackContext(mediaFileId);
		assertFound(metadata, "Metadata", mediaFile.metadataId);

		const [overview, preferences, delay, library] = await Promise.all([
			loadPlaybackOverview(
				wantsSection(include, "progress") || wantsSection(include, "nextEpisode"),
				mediaFile.metadataId,
				profileId,
				episode,
			),
			profilePreferencesRepository.getEffective({ profileId }),
			loadSubtitleDelay(wantsSection(include, "subtitleDelayMs"), mediaFileId, mediaFile.metadataId, profileId),
			legacyLibrary(mediaFile.library),
		]);

		// The contract field means "the episode after this one"; the overview
		// derives it from the show data it already loaded. The show-level
		// smart-play suggestion (type "continue") points back at the current
		// file, so it must not leak in as a next-episode target.
		const nextEpisode = overview?.nextEpisode ?? null;

		// The aggregate carries the most recently played version's progress.
		// Fall back to this exact file when that version's runtime differs
		// too much from the file being opened.
		const progress = selectCompatibleProgress(
			[
				episode ? overview?.progress.episodes[episode.id]?.progress : overview?.progress.progress,
				overview?.progress.fileProgress[mediaFileId]?.progress,
			],
			mediaFile.duration,
		);

		const wantsSegments = wantsSection(include, "segments") || wantsSection(include, "segmentModes");
		const segmentDecision = wantsSegments ? decideSegments(markers, preferences) : undefined;

		return withActions(
			{
				mediaFile: { ...mediaFile, library },
				metadata: withoutFolderPath(metadata),
				effectivePreferences: resolveEffectivePlaybackPreferences(preferences, serverConfig.stream.maxPerStreamBandwidthKbps),
				...includedSections(include, {
					episode: episode ? withoutPreferredMediaFile(episode) : null,
					markers,
					subtitles: mediaFile.subtitles.map(toPublicSubtitle),
					progress,
					nextEpisode,
					chapters,
					segments: segmentDecision?.segments,
					segmentModes: segmentDecision?.modes,
					subtitleDelayMs: delay?.subtitleDelayMs,
				}),
			},
			wantsSection(include, "actions") && actionContext ? mediaFileActions({ ...actionContext, mediaFile }) : undefined,
		);
	});
}
