import { eq } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { CONTINUE_WATCHING_PINS_KEY, continueWatchingPinsCodec, profilePreferencesRepository } from "./profile-preferences.repository";

/**
 * Drops deleted titles from every profile's pins and returns the changed profile ids. With
 * `tx` the unpins join the caller's transaction and the caller drops the returned profiles'
 * caches (`invalidateProfile`) after it commits; without one each unpin commits (and drops
 * its cache) on its own through the repository.
 */
export async function pruneContinueWatchingPins({
	metadataIds,
	tx,
}: {
	metadataIds: readonly string[];
	tx?: DatabaseTransaction | undefined;
}): Promise<string[]> {
	if (metadataIds.length === 0) return [];

	const removed = new Set(metadataIds);
	const overrides = schema.profilePreferenceOverrides;
	const rows = await databaseFactory
		.getClient({ tx })
		.select({ profileId: overrides.profileId, value: overrides.value })
		.from(overrides)
		.where(eq(overrides.key, CONTINUE_WATCHING_PINS_KEY));
	const affected: string[] = [];
	for (const row of rows) {
		const stale = (continueWatchingPinsCodec.parse(row.value) ?? []).filter((id) => removed.has(id));
		if (stale.length === 0) continue;

		affected.push(row.profileId);
		for (const metadataId of stale) {
			await profilePreferencesRepository.setContinueWatchingPin({ profileId: row.profileId, metadataId, pinned: false, tx });
		}
	}

	return affected;
}
