import { eq } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";

import { CONTINUE_WATCHING_PINS_KEY, continueWatchingPinsCodec, profilePreferencesRepository } from "./profile-preferences.repository";

/** One profile's pinned title, used by merge planning to move pins onto the surviving title. */
export interface ContinueWatchingPinRow {
	metadataId: string;
	profileId: string;
}

/** Every pin of the given titles, sorted by profile and title id so plans and conflicts stay deterministic. */
export async function findContinueWatchingPinsByMetadata(
	metadataIds: readonly string[],
	tx?: DatabaseTransaction,
): Promise<ContinueWatchingPinRow[]> {
	if (metadataIds.length === 0) return [];

	const wanted = new Set(metadataIds);
	const overrides = schema.profilePreferenceOverrides;
	const rows = await databaseFactory
		.getClient({ tx })
		.select({ profileId: overrides.profileId, value: overrides.value })
		.from(overrides)
		.where(eq(overrides.key, CONTINUE_WATCHING_PINS_KEY));
	const pins: ContinueWatchingPinRow[] = [];
	for (const row of rows) {
		for (const metadataId of continueWatchingPinsCodec.parse(row.value) ?? []) {
			if (wanted.has(metadataId)) pins.push({ metadataId, profileId: row.profileId });
		}
	}
	pins.sort((left, right) => left.profileId.localeCompare(right.profileId) || left.metadataId.localeCompare(right.metadataId));

	return pins;
}

/**
 * Removes one merged source title from every profile's pins and moves the pin of the listed
 * profiles onto the target title. With `tx` the writes join the caller's transaction and the
 * caller drops the returned profiles' caches after it commits.
 */
export async function transferContinueWatchingPins({
	sourceId,
	targetId,
	moveProfileIds,
	tx,
}: {
	sourceId: string;
	targetId: string;
	moveProfileIds: readonly string[];
	tx: DatabaseTransaction;
}): Promise<string[]> {
	const sourcePins = await findContinueWatchingPinsByMetadata([sourceId], tx);
	const moveProfiles = new Set(moveProfileIds);
	const affected: string[] = [];
	for (const pin of sourcePins) {
		await profilePreferencesRepository.setContinueWatchingPin({ profileId: pin.profileId, metadataId: sourceId, pinned: false, tx });
		if (moveProfiles.has(pin.profileId)) {
			await profilePreferencesRepository.setContinueWatchingPin({ profileId: pin.profileId, metadataId: targetId, pinned: true, tx });
		}
		affected.push(pin.profileId);
	}

	return affected;
}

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
