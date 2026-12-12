import { eq, sql } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";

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
