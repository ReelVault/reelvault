import { eq, inArray, sql } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";

/**
 * File and enabled counts for a title's actions, in one aggregate statement.
 * No hydration and no policy filter: the detail read already gated the title
 * itself, so the counts cover every stored file of the title.
 */
export async function findMediaFileActionCounts(metadataId: string): Promise<{ fileCount: number; enabledCount: number }> {
	const [row] = await databaseFactory
		.getClient()
		.select({
			fileCount: sql<number>`count(*)`.mapWith(Number),
			enabledCount: sql<number>`coalesce(sum(case when ${schema.mediaFiles.isEnabled} <> 0 then 1 else 0 end), 0)`.mapWith(Number),
		})
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.metadataId, metadataId));

	return row ?? { fileCount: 0, enabledCount: 0 };
}

/**
 * File and enabled counts for several titles in one grouped statement per
 * chunk. Titles with no files are absent from the map; callers default them
 * to zero counts, exactly as the single-title read above does.
 */
export async function findMediaFileActionCountsByMetadataIds(
	metadataIds: readonly string[],
): Promise<Map<string, { fileCount: number; enabledCount: number }>> {
	const rows = await mapChunked([...metadataIds], (idChunk) =>
		databaseFactory
			.getClient()
			.select({
				metadataId: schema.mediaFiles.metadataId,
				fileCount: sql<number>`count(*)`.mapWith(Number),
				enabledCount: sql<number>`coalesce(sum(case when ${schema.mediaFiles.isEnabled} <> 0 then 1 else 0 end), 0)`.mapWith(Number),
			})
			.from(schema.mediaFiles)
			.where(inArray(schema.mediaFiles.metadataId, idChunk))
			.groupBy(schema.mediaFiles.metadataId),
	);

	const countsByMetadataId = new Map<string, { fileCount: number; enabledCount: number }>();
	for (const row of rows) {
		countsByMetadataId.set(row.metadataId, { fileCount: row.fileCount, enabledCount: row.enabledCount });
	}

	return countsByMetadataId;
}
