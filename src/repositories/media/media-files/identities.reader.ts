import { eq, inArray } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";

/**
 * Batched form of the library-join identity read: the same existence probe
 * (`findIdentityWithLibrary` in queries.reader) for many ids in chunked
 * statements — a file whose library is gone reads as absent.
 */
export async function findIdentitiesWithLibraryByIds(
	ids: readonly string[],
	tx?: DatabaseTransaction,
): Promise<Array<{ id: string; metadataId: string }>> {
	if (ids.length === 0) return [];

	return await mapChunked(ids, (chunkIds) =>
		databaseFactory
			.getClient({ tx })
			.select({ id: schema.mediaFiles.id, metadataId: schema.mediaFiles.metadataId })
			.from(schema.mediaFiles)
			.innerJoin(schema.libraries, eq(schema.mediaFiles.libraryId, schema.libraries.id))
			.where(inArray(schema.mediaFiles.id, chunkIds)),
	);
}
