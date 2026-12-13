import { and, eq, ne } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";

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
