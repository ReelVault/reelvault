import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { assertExists } from "@/utils/errors/domain.errors";

/**
 * Every id must be a catalog title: a stale id is a 404 here, not an FK violation
 * surfacing as a 500. The existence check needs no relation graph, so it reads only ids.
 * Passing `tx` reads inside the caller's transaction, so the check and the write it guards
 * see the same committed state.
 */
export async function assertMetadataExists(metadataIds: readonly string[], tx?: DatabaseTransaction): Promise<void> {
	const existing = await metadataRepository.findExistingIds(metadataIds, tx);
	const missing = metadataIds.find((metadataId) => !existing.has(metadataId));
	assertExists(missing === undefined, "Metadata", missing);
}
