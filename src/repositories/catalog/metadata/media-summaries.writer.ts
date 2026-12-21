import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";

import { refreshFolderPath } from "./folder-path.writer";
import { refreshLatestMediaCreatedAt } from "./media-presence.writer";
import { refreshRuntimeSeconds } from "./runtime-seconds.writer";

/**
 * Refreshes every metadata column derived from the media-file graph. Callers
 * that linked, re-pointed or removed files use this once so the presence stamp,
 * the runtime and the folder path always move together.
 */
export async function refreshMediaSummaries(metadataIds: readonly string[], tx?: DatabaseTransaction): Promise<void> {
	await refreshLatestMediaCreatedAt(metadataIds, tx);
	await refreshRuntimeSeconds(metadataIds, tx);
	await refreshFolderPath(metadataIds, tx);
}
