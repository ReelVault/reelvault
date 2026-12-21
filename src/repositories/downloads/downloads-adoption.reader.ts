import { and, eq, inArray } from "drizzle-orm";

import type { DownloadQuality } from "@/integrations/drizzle-orm/constants/downloads.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";

/**
 * The (media file, quality) pairs among `mediaFileIds` the profile already
 * has a row for (any status), chunked. Filtered by the candidate ids rather
 * than capped like `findByProfile`, so an owned pair is found however many
 * rows the profile has.
 */
export async function findExistingQualityPairsByProfileAndMedia(
	profileId: string,
	mediaFileIds: readonly string[],
): Promise<Array<{ mediaFileId: string; quality: DownloadQuality }>> {
	if (mediaFileIds.length === 0) return [];

	return await mapChunked(mediaFileIds, (chunkIds) =>
		databaseFactory
			.getClient()
			.select({ mediaFileId: schema.downloads.mediaFileId, quality: schema.downloads.quality })
			.from(schema.downloads)
			.where(and(eq(schema.downloads.profileId, profileId), inArray(schema.downloads.mediaFileId, chunkIds))),
	);
}
