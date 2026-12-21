import { and, eq, inArray, ne } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";

/**
 * The path and owning library of every file of a title, in the same scan
 * order as `findRootsByMetadataId`. Only these two columns leave the
 * database: the min-path caller needs no other field of the full row.
 */
export async function findPathsAndLibrariesByMetadataId(metadataId: string): Promise<Array<{ filePath: string; libraryId: string }>> {
	return await databaseFactory
		.getClient()
		.select({ filePath: schema.mediaFiles.filePath, libraryId: schema.mediaFiles.libraryId })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.metadataId, metadataId));
}

/**
 * The five columns a sidecar sync consumes for every file of a title, in the
 * same scan order as `findRootsByMetadataId`. The sync groups by library and
 * hands the rest to the sidecar storage service unchanged.
 */
export async function findSidecarFilesByMetadataId(
	metadataId: string,
): Promise<Array<{ filePath: string; metadataId: string; movieId: string | null; episodeId: string | null; libraryId: string }>> {
	return await databaseFactory
		.getClient()
		.select({
			filePath: schema.mediaFiles.filePath,
			metadataId: schema.mediaFiles.metadataId,
			movieId: schema.mediaFiles.movieId,
			episodeId: schema.mediaFiles.episodeId,
			libraryId: schema.mediaFiles.libraryId,
		})
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.metadataId, metadataId));
}

/** The first non-empty file path of a title in scan order, in one narrow statement. */
export async function findFirstFilePathByMetadataId(metadataId: string): Promise<string | undefined> {
	const [row] = await databaseFactory
		.getClient()
		.select({ filePath: schema.mediaFiles.filePath })
		.from(schema.mediaFiles)
		.where(and(eq(schema.mediaFiles.metadataId, metadataId), ne(schema.mediaFiles.filePath, "")))
		.limit(1);

	return row?.filePath;
}

export interface MediaFileAdoptionSource {
	readonly id: string;
	readonly filePath: string;
	readonly size: number | null;
	readonly sourceMtimeMs: number | null;
}

/**
 * The flat source fields download adoption reads, for many paths in chunked
 * narrow statements instead of one hydrated read per path. The library join
 * keeps the hydrating read's contract (a file whose library is gone reads as
 * absent), and the first row per path wins — a multi-episode file owns one
 * row per episode at the same path, and the single-row read returned the
 * first of them.
 */
export async function findByFilePaths(filePaths: readonly string[]): Promise<Map<string, MediaFileAdoptionSource>> {
	if (filePaths.length === 0) return new Map();

	const rows = await mapChunked(filePaths, (chunkPaths) =>
		databaseFactory
			.getClient()
			.select({
				id: schema.mediaFiles.id,
				filePath: schema.mediaFiles.filePath,
				size: schema.mediaFiles.size,
				sourceMtimeMs: schema.mediaFiles.sourceMtimeMs,
			})
			.from(schema.mediaFiles)
			.innerJoin(schema.libraries, eq(schema.mediaFiles.libraryId, schema.libraries.id))
			.where(inArray(schema.mediaFiles.filePath, chunkPaths)),
	);

	const byPath = new Map<string, MediaFileAdoptionSource>();
	for (const row of rows) {
		if (!byPath.has(row.filePath)) byPath.set(row.filePath, row);
	}

	return byPath;
}
