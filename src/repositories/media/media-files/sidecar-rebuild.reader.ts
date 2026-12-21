import { asc, eq, inArray, type SQL } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";

/** The five columns a sidecar rebuild needs — no streams, subtitles or library relations. */
export interface SidecarRebuildMediaRow {
	readonly libraryId: string;
	readonly metadataId: string;
	readonly movieId: string | null;
	readonly episodeId: string | null;
	readonly filePath: string;
}

function selectRows(where: SQL | undefined, limit: number): Promise<SidecarRebuildMediaRow[]> {
	return databaseFactory
		.getClient()
		.select({
			libraryId: schema.mediaFiles.libraryId,
			metadataId: schema.mediaFiles.metadataId,
			movieId: schema.mediaFiles.movieId,
			episodeId: schema.mediaFiles.episodeId,
			filePath: schema.mediaFiles.filePath,
		})
		.from(schema.mediaFiles)
		.where(where)
		.orderBy(asc(schema.mediaFiles.id))
		.limit(limit);
}

/** Narrow, ordered read of the media rows behind an admin sidecar rebuild. */
export async function findSidecarRebuildRows(request: {
	libraryId?: string | undefined;
	metadataIds?: string[] | undefined;
	limit: number;
}): Promise<SidecarRebuildMediaRow[]> {
	if (request.libraryId !== undefined) return await selectRows(eq(schema.mediaFiles.libraryId, request.libraryId), request.limit);

	const metadataIds = request.metadataIds ?? [];
	if (metadataIds.length === 0) return [];

	const rows = await mapChunked(
		metadataIds,
		async (chunk) => await selectRows(inArray(schema.mediaFiles.metadataId, chunk), request.limit),
	);

	return rows.flat().slice(0, request.limit);
}
