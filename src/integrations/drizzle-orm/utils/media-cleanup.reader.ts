import { eq, inArray, type SQL } from "drizzle-orm";

import { systemResourcesService } from "@/config/system-resources.service";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";

interface SubtitleMediaFileReference {
	subtitleId: string;
	mediaFilePath: string;
}

export interface MediaCleanupData {
	artifactStorageKeys: string[];
	/** Null subtitles are dropped by library deletes, mapped through by the others. */
	subtitleFilePaths: Array<string | null>;
	subtitleIds: string[];
	/** The video each subtitle belongs to, so its path-keyed and sidecar renditions can be removed. */
	subtitleMediaFilePaths?: SubtitleMediaFileReference[];
}

/**
 * Maps the cleanup rows shared by every media-file delete path. Callers that
 * only delete sidecar files (library removal) drop subtitles without a path;
 * the others map the null through so the cleanup step can decide.
 */
export function toMediaCleanupData(
	subtitles: ReadonlyArray<{ id: string; filePath: string | null; mediaFilePath: string | null }>,
	artifacts: ReadonlyArray<{ storageKey: string }>,
	{ filterNullSubtitlePaths = false }: { filterNullSubtitlePaths?: boolean } = {},
): MediaCleanupData {
	return {
		artifactStorageKeys: artifacts.map((artifact) => artifact.storageKey),
		subtitleFilePaths: filterNullSubtitlePaths
			? subtitles.flatMap((subtitle) => (subtitle.filePath ? [subtitle.filePath] : []))
			: subtitles.map((subtitle) => subtitle.filePath),
		subtitleIds: subtitles.map((subtitle) => subtitle.id),
		subtitleMediaFilePaths: subtitles.flatMap((subtitle) =>
			subtitle.mediaFilePath ? [{ subtitleId: subtitle.id, mediaFilePath: subtitle.mediaFilePath }] : [],
		),
	};
}

/**
 * Collects artifact keys and subtitle references of every media file matching
 * `where` (a predicate on `media_files`) — the joined query shared by metadata
 * and library deletes.
 */
export async function findMediaCleanupData({
	where,
	tx,
	filterNullSubtitlePaths = false,
}: {
	where: SQL;
	tx?: DatabaseTransaction | undefined;
	filterNullSubtitlePaths?: boolean;
}): Promise<MediaCleanupData> {
	const client = databaseFactory.getClient({ tx });
	const artifacts = await client
		.select({ storageKey: schema.mediaArtifacts.storageKey })
		.from(schema.mediaArtifacts)
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, schema.mediaArtifacts.mediaFileId))
		.where(where);
	const subtitles = await client
		.select({ id: schema.subtitles.id, filePath: schema.subtitles.filePath, mediaFilePath: schema.mediaFiles.filePath })
		.from(schema.subtitles)
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, schema.subtitles.mediaFileId))
		.where(where);

	return toMediaCleanupData(subtitles, artifacts, { filterNullSubtitlePaths });
}

type CleanupClient = ReturnType<typeof databaseFactory.getClient>;

function selectSubtitleRefsByMediaFileIds(client: CleanupClient, mediaFileIds: readonly string[]) {
	return client
		.select({
			id: schema.subtitles.id,
			filePath: schema.subtitles.filePath,
			mediaFilePath: schema.mediaFiles.filePath,
			mediaFileId: schema.subtitles.mediaFileId,
		})
		.from(schema.subtitles)
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, schema.subtitles.mediaFileId))
		.where(inArray(schema.subtitles.mediaFileId, [...mediaFileIds]));
}

function selectArtifactKeysByMediaFileIds(client: CleanupClient, mediaFileIds: readonly string[]) {
	return client
		.select({ storageKey: schema.mediaArtifacts.storageKey, mediaFileId: schema.mediaArtifacts.mediaFileId })
		.from(schema.mediaArtifacts)
		.where(inArray(schema.mediaArtifacts.mediaFileId, [...mediaFileIds]));
}

/**
 * Collects artifact keys and subtitle references for a list of media file ids,
 * chunked so one statement cannot exceed SQLite's bound-variable limit.
 */
export async function findCleanupDataForMediaFileIds(mediaFileIds: readonly string[], tx?: DatabaseTransaction): Promise<MediaCleanupData> {
	if (mediaFileIds.length === 0) return toMediaCleanupData([], []);

	const client = databaseFactory.getClient({ tx });
	// Outside a transaction the chunks run with a bounded concurrency: an unbounded
	// Promise.all over every chunk would open one statement per chunk at once.
	// Inside a transaction every statement is awaited in turn.
	const concurrency = tx ? undefined : systemResourcesService.getIoConcurrency();
	const subtitles = await mapChunked(mediaFileIds, async (idChunk) => await selectSubtitleRefsByMediaFileIds(client, idChunk), {
		concurrency,
	});
	const artifacts = await mapChunked(mediaFileIds, async (idChunk) => await selectArtifactKeysByMediaFileIds(client, idChunk), {
		concurrency,
	});

	return toMediaCleanupData(subtitles, artifacts);
}

/** The files one media file's deletion must remove, grouped so a failed removal can keep just that row. */
export interface MediaFileCleanupGroup {
	mediaFileId: string;
	artifactStorageKeys: string[];
	subtitleFilePaths: Array<string | null>;
	subtitleIds: string[];
	subtitleMediaFilePaths: SubtitleMediaFileReference[];
}

/**
 * The grouped counterpart of {@link findCleanupDataForMediaFileIds}: one group
 * per media file id, in input order, so the scanner cleanup can delete files
 * and rows per record — a record whose files survive stays for the next scan.
 */
export async function findGroupedCleanupDataForMediaFileIds(
	mediaFileIds: readonly string[],
	tx?: DatabaseTransaction,
): Promise<MediaFileCleanupGroup[]> {
	if (mediaFileIds.length === 0) return [];

	const groups = new Map<string, MediaFileCleanupGroup>();
	for (const mediaFileId of mediaFileIds) {
		groups.set(mediaFileId, {
			mediaFileId,
			artifactStorageKeys: [],
			subtitleFilePaths: [],
			subtitleIds: [],
			subtitleMediaFilePaths: [],
		});
	}

	const client = databaseFactory.getClient({ tx });
	// Outside a transaction the chunks run with a bounded concurrency: an unbounded
	// Promise.all over every chunk would open one statement per chunk at once.
	// Inside a transaction every statement is awaited in turn.
	const concurrency = tx ? undefined : systemResourcesService.getIoConcurrency();
	const subtitles = await mapChunked(mediaFileIds, async (idChunk) => await selectSubtitleRefsByMediaFileIds(client, idChunk), {
		concurrency,
	});
	for (const subtitle of subtitles) {
		const group = groups.get(subtitle.mediaFileId);
		if (!group) continue;

		group.subtitleFilePaths.push(subtitle.filePath);
		group.subtitleIds.push(subtitle.id);
		if (subtitle.mediaFilePath) group.subtitleMediaFilePaths.push({ subtitleId: subtitle.id, mediaFilePath: subtitle.mediaFilePath });
	}

	const artifacts = await mapChunked(mediaFileIds, async (idChunk) => await selectArtifactKeysByMediaFileIds(client, idChunk), {
		concurrency,
	});
	for (const artifact of artifacts) {
		groups.get(artifact.mediaFileId)?.artifactStorageKeys.push(artifact.storageKey);
	}

	return [...groups.values()];
}
