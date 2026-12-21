import type {
	EpisodeWithRelations,
	FieldsQuery,
	MediaFileFilters,
	MediaFileSorting,
	MediaMarker,
	Metadata,
	Page,
	PaginationQuery,
	PlaybackArtifact,
	SelectFields,
} from "@reelvault/sdk/common";

import { createPageResponse, resolvePageParams } from "@/integrations/drizzle-orm/query/pagination.utils";
import { type PublicMediaChapter, toPublicChapters } from "@/integrations/drizzle-orm/utils/media-chapter.mapper";
import { toPublicMarker } from "@/integrations/drizzle-orm/utils/media-marker.mapper";
import { mediaChaptersRepository } from "@/repositories/media/media-chapters.repository";
import { type LocalMediaFileWithRelation, toWireMediaFileWithRelations } from "@/repositories/media/media-files.utils";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { type MediaMarkerListQuery, mediaMarkersRepository } from "@/repositories/media/media-markers.repository";
import { mediaArtifactsService } from "@/services/artifacts/media-artifacts.service";
import { mediaFileActions, type ResourceActionContext, withActions } from "@/services/auth/permissions/resource-actions.service";
import { contentRatingPolicyForProfile } from "@/services/users/ratings/content-rating.service";
import { assertExists, assertFound } from "@/utils/errors/domain.errors";
import { selectPreferredMediaFile } from "@/utils/media/preferred-media-file.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { mediaFilesLog } from "./media-files.logger";

export async function assertMediaFileExists(mediaFileId: string): Promise<void> {
	const mediaFileExists = await mediaRepository.isExists({ primaryId: mediaFileId });
	assertExists(mediaFileExists, "MediaFile", mediaFileId);
}

/**
 * Rows already prove the file exists, so a populated result needs no existence
 * query. Only an empty result needs the extra read to tell "no markers" from a
 * missing file (which stays a 404).
 */
async function assertFileForEmptyResult(
	mediaFileId: string,
	rows: readonly unknown[],
	skipExistsCheck: boolean | undefined,
): Promise<void> {
	if (rows.length > 0 || skipExistsCheck) return;

	await assertMediaFileExists(mediaFileId);
}

/**
 * The route passes the include set it parsed: without `streams` in it the
 * repository skips the stream reads it would only prune. Internal callers
 * pass no set and keep the default (streams loaded per `fields`).
 */
function mediaFileReadOptions(
	included: ReadonlySet<string> | undefined,
): { includeStreams: boolean; includeConfiguration: boolean } | undefined {
	if (included === undefined) return undefined;

	return { includeStreams: included.has("streams"), includeConfiguration: included.has("configuration") };
}

export async function getAll<F extends string>(
	query?: PaginationQuery & FieldsQuery<F> & MediaFileFilters & MediaFileSorting,
	viewerProfileId?: string,
	included?: ReadonlySet<string>,
): Promise<Page<SelectFields<LocalMediaFileWithRelation, F>>> {
	return await runSafely(mediaFilesLog, "getAll", async () => {
		// Set after the client's query is spread in, so a `contentRatingPolicy` key sent by a client is replaced, never read.
		const contentRatingPolicy = await contentRatingPolicyForProfile(viewerProfileId);

		return await mediaRepository.findPage({ ...query, contentRatingPolicy }, mediaFileReadOptions(included));
	});
}

/**
 * The first `limit` media files of a title plus whether another page exists,
 * without paying for a page total nobody reads.
 */
export async function getFirstPageByMetadataId(metadataId: string, limit: number, viewerProfileId?: string) {
	return await runSafely(mediaFilesLog, "getFirstPageByMetadataId", async () => {
		const contentRatingPolicy = await contentRatingPolicyForProfile(viewerProfileId);

		return await mediaRepository.findFirstPageByMetadataId(metadataId, limit, contentRatingPolicy);
	});
}

/** The file counts a title's actions need, without loading the files themselves. */
export async function getMediaFileActionCounts(metadataId: string) {
	return await runSafely(
		mediaFilesLog,
		"getMediaFileActionCounts",
		async () => await mediaRepository.findMediaFileActionCounts(metadataId),
	);
}

/** The file counts several titles' actions need in one grouped read; titles without files are absent from the map. */
export async function getMediaFileActionCountsByMetadataIds(metadataIds: readonly string[]) {
	return await runSafely(
		mediaFilesLog,
		"getMediaFileActionCountsByMetadataIds",
		async () => await mediaRepository.findMediaFileActionCountsByMetadataIds(metadataIds),
	);
}

export async function getById<F extends string>(
	mediaFileId: string,
	query?: FieldsQuery<F>,
	actionContext?: ResourceActionContext,
	included?: ReadonlySet<string>,
): Promise<SelectFields<LocalMediaFileWithRelation, F>> {
	return await runSafely(mediaFilesLog, "getById", async () => {
		const media = await mediaRepository.findByIdForRead(mediaFileId, query, mediaFileReadOptions(included));

		assertFound(media, "MediaFile", mediaFileId);

		return withActions(media, actionContext && mediaFileActions({ ...actionContext, mediaFile: media }));
	});
}

/** Playback view payload: the file, its markers and chapters, its root metadata row and its episode, read in one statement. */
export interface PlaybackContextData {
	mediaFile: LocalMediaFileWithRelation;
	metadata: Metadata | undefined;
	episode: EpisodeWithRelations | undefined;
	markers: MediaMarker[];
	chapters: PublicMediaChapter[];
}

/** The playback view's bootstrap read — one statement instead of file + markers + root metadata + episode. */
export async function getPlaybackContext(mediaFileId: string): Promise<PlaybackContextData> {
	return await runSafely(mediaFilesLog, "getPlaybackContext", async () => {
		const context = await mediaRepository.findPlaybackContext(mediaFileId);
		assertFound(context, "MediaFile", mediaFileId);

		let metadata: Metadata | undefined;
		if (context.metadata) {
			metadata = {
				...context.metadata,
				createdAt: context.metadata.createdAt.toISOString(),
				updatedAt: context.metadata.updatedAt.toISOString(),
			};
		}

		let episode: EpisodeWithRelations | undefined;
		if (context.episode) {
			episode = {
				...context.episode,
				createdAt: context.episode.createdAt.toISOString(),
				updatedAt: context.episode.updatedAt.toISOString(),
				mediaFiles: context.episode.mediaFiles.map((file) => ({
					...file,
					createdAt: file.createdAt.toISOString(),
					updatedAt: file.updatedAt.toISOString(),
				})),
				preferredMediaFileId: selectPreferredMediaFile(context.episode.mediaFiles)?.id ?? null,
			};
		}

		return {
			mediaFile: toWireMediaFileWithRelations(context.mediaFile),
			metadata,
			episode,
			markers: context.markers.map((item) => toPublicMarker(item)),
			chapters: toPublicChapters(context.chapters),
		};
	});
}

export async function listArtifacts(mediaFileId: string, options?: { skipExistsCheck?: boolean }): Promise<PlaybackArtifact[]> {
	return await runSafely(mediaFilesLog, "listArtifacts", async () => {
		const artifacts = await mediaArtifactsService.list(mediaFileId);
		await assertFileForEmptyResult(mediaFileId, artifacts, options?.skipExistsCheck);

		return artifacts;
	});
}

export async function getArtifact(mediaFileId: string, artifactId: string): Promise<{ artifact: PlaybackArtifact; file: Blob }> {
	// A client can still hold a sprite URL from a replaced trickplay generation;
	// a missing artifact is a normal 404, not a MediaService failure.
	return await runSafely(
		mediaFilesLog,
		"getArtifact",
		async () => {
			const artifact = await mediaArtifactsService.findFile(mediaFileId, artifactId);
			assertFound(artifact, "PlaybackArtifact", artifactId);

			return artifact;
		},
		{ expectedErrorCodes: ["entity.not_found"] },
	);
}

export async function listMarkers(mediaFileId: string, options?: { skipExistsCheck?: boolean }): Promise<MediaMarker[]> {
	return await runSafely(mediaFilesLog, "listMarkers", async () => {
		const markers = await mediaMarkersRepository.findByMediaFileId(mediaFileId);
		await assertFileForEmptyResult(mediaFileId, markers, options?.skipExistsCheck);

		return markers.map((item) => toPublicMarker(item));
	});
}

/** Container chapters of one file in playback order; distinct from intro/credits markers. */
export async function listChapters(mediaFileId: string, options?: { skipExistsCheck?: boolean }): Promise<PublicMediaChapter[]> {
	return await runSafely(mediaFilesLog, "listChapters", async () => {
		const chapters = await mediaChaptersRepository.findByMediaFileId(mediaFileId);
		await assertFileForEmptyResult(mediaFileId, chapters, options?.skipExistsCheck);

		return toPublicChapters(chapters);
	});
}

/**
 * Artifacts of several files grouped by file. The caller already holds rows
 * proving each file exists (a list page), so no per-file existence read runs.
 */
export async function listArtifactsByMediaFileIds(mediaFileIds: readonly string[]): Promise<Map<string, PlaybackArtifact[]>> {
	return await runSafely(
		mediaFilesLog,
		"listArtifactsByMediaFileIds",
		async () => await mediaArtifactsService.listByMediaFileIds(mediaFileIds),
	);
}

/** Container chapters of several files grouped by file, each in playback order — one read for the page. */
export async function listChaptersByMediaFileIds(mediaFileIds: readonly string[]): Promise<Map<string, PublicMediaChapter[]>> {
	return await runSafely(mediaFilesLog, "listChaptersByMediaFileIds", async () => {
		const chapters = await mediaChaptersRepository.findByMediaFileIds(mediaFileIds);
		const rowsByFileId = new Map<string, Array<(typeof chapters)[number]>>();
		for (const chapter of chapters) {
			const existing = rowsByFileId.get(chapter.mediaFileId);
			if (existing) existing.push(chapter);
			else rowsByFileId.set(chapter.mediaFileId, [chapter]);
		}

		const chaptersByFileId = new Map<string, PublicMediaChapter[]>();
		for (const [mediaFileId, rows] of rowsByFileId) {
			chaptersByFileId.set(mediaFileId, toPublicChapters(rows));
		}

		return chaptersByFileId;
	});
}

export async function listAllMarkers(query: MediaMarkerListQuery & { page?: number } = {}) {
	return await runSafely(mediaFilesLog, "listAllMarkers", async () => {
		// Filters and LIMIT run in SQL — fetching every marker row to filter or slice in JS
		// would read the whole table on a user-triggerable route.
		const pagination = resolvePageParams(query, { defaultLimit: 100 });
		const { rows, total } = await mediaMarkersRepository.findPage({ ...query, limit: pagination.limit, offset: pagination.offset });

		return createPageResponse({ total, pagination, data: rows.map((item) => toPublicMarker(item)) });
	});
}
