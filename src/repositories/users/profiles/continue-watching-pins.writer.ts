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
	const changesByProfile = new Map<string, { add: string[]; remove: string[] }>();
	for (const pin of sourcePins) {
		const change = changesByProfile.get(pin.profileId) ?? { add: [], remove: [] };
		change.remove.push(sourceId);
		if (moveProfiles.has(pin.profileId)) change.add.push(targetId);
		changesByProfile.set(pin.profileId, change);
		affected.push(pin.profileId);
	}

	// One read-modify-write per profile instead of one per pin: the unpin and the pin commute on the same row.
	for (const [profileId, change] of changesByProfile) {
		await profilePreferencesRepository.updateContinueWatchingPins({ profileId, ...change, tx });
	}

	return affected;
}

/**
 * Drops deleted titles from every profile's pins and returns the changed profile ids. With
 * `tx` the writes join the caller's transaction and the caller drops the returned profiles'
 * caches (`invalidateProfile`) after it commits; without one the sweep runs in its own
 * immediate transaction and drops each changed profile's cache after it commits.
 */
export async function pruneContinueWatchingPins({
	metadataIds,
	tx,
}: {
	metadataIds: readonly string[];
	tx?: DatabaseTransaction | undefined;
}): Promise<string[]> {
	if (metadataIds.length === 0) return [];

	if (!tx) {
		// One transaction for the sweep: every profile's pins are rewritten from the same snapshot,
		// and each changed profile's cache drops only after it commits.
		const affected = await databaseFactory.transaction(async (innerTx) => await pruneContinueWatchingPins({ metadataIds, tx: innerTx }), {
			immediate: true,
		});
		for (const profileId of affected) profilePreferencesRepository.invalidateProfile(profileId);

		return affected;
	}

	const removed = new Set(metadataIds);
	const overrides = schema.profilePreferenceOverrides;
	const rows = await databaseFactory
		.getClient({ tx })
		.select({ profileId: overrides.profileId, value: overrides.value })
		.from(overrides)
		.where(eq(overrides.key, CONTINUE_WATCHING_PINS_KEY));
	const affected: string[] = [];
	for (const row of rows) {
		const current = continueWatchingPinsCodec.parse(row.value) ?? [];
		const remaining = current.filter((id) => !removed.has(id));
		if (remaining.length === current.length) continue;

		affected.push(row.profileId);
		// The row was read above: write the filtered list instead of re-reading it per pin.
		await profilePreferencesRepository.writeContinueWatchingPins({ profileId: row.profileId, pins: remaining, tx });
	}

	return affected;
}
