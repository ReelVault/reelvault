import { and, asc, eq, gt, gte, lt, or, type SQL } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";

/**
 * Keyset page of file stats inside one `file_path` range — the scanner's
 * single-root diff reads only the rows under its root instead of paging the
 * whole library. The cursor is the previous page's last `(file_path, id)`
 * pair: multi-episode files own several rows per path, so a path-only cursor
 * would skip the rows of a duplicate path straddling a page boundary. The
 * range is served by `media_files_file_path_idx`.
 */
export async function findStatsByLibraryIdPathPage({
	libraryId,
	lowerBound,
	upperBound,
	afterFilePath,
	afterId,
	limit,
	tx,
}: {
	libraryId: string;
	lowerBound: string;
	upperBound: string;
	afterFilePath?: string | undefined;
	afterId?: string | undefined;
	limit: number;
	tx?: DatabaseTransaction | undefined;
}): Promise<
	Array<{
		id: string;
		filePath: string;
		size: number | null;
		sourceMtimeMs: number | null;
	}>
> {
	let afterCursor: SQL | undefined;
	if (afterFilePath !== undefined && afterId !== undefined) {
		afterCursor = or(
			gt(schema.mediaFiles.filePath, afterFilePath),
			and(eq(schema.mediaFiles.filePath, afterFilePath), gt(schema.mediaFiles.id, afterId)),
		);
	}

	return await databaseFactory
		.getClient({ tx })
		.select({
			id: schema.mediaFiles.id,
			filePath: schema.mediaFiles.filePath,
			size: schema.mediaFiles.size,
			sourceMtimeMs: schema.mediaFiles.sourceMtimeMs,
		})
		.from(schema.mediaFiles)
		.where(
			and(
				eq(schema.mediaFiles.libraryId, libraryId),
				gte(schema.mediaFiles.filePath, lowerBound),
				lt(schema.mediaFiles.filePath, upperBound),
				afterCursor,
			),
		)
		.orderBy(asc(schema.mediaFiles.filePath), asc(schema.mediaFiles.id))
		.limit(limit);
}
