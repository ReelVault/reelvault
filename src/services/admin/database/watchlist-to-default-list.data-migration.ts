import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { playlistItemsRepository } from "@/repositories/playlists/playlist-items.repository";
import { playlistsRepository } from "@/repositories/playlists/playlists.repository";
import { watchlistCopyReader } from "@/repositories/playlists/watchlist-copy.reader";
import { DomainError } from "@/utils/errors/domain.errors";

import type { DataMigration } from "./data-migration.types";

/**
 * Copies every profile's watchlist into its system default list.
 *
 * Copy-only and idempotent: the `watchlist` table is read, never rewritten or deleted (it stays
 * frozen for the 1.6 compat horizon). Positions follow the watchlist rows' creation order, so the
 * copy lands in the order the titles were saved; a title already on the list (a resumed run, or a
 * list the profile already used) is skipped and the remaining titles append after it.
 */
async function copyProfileWatchlist(tx: DatabaseTransaction, profileId: string): Promise<void> {
	const playlist = await playlistsRepository.ensureDefaultForProfile(profileId, tx);
	const sourceRows = await watchlistCopyReader.findWatchlistRows(tx, profileId);
	if (sourceRows.length === 0) return;

	const present = new Set(await watchlistCopyReader.findItemMetadataIds(tx, playlist.id));
	const missing = sourceRows.filter((row) => !present.has(row.metadataId));
	if (missing.length === 0) return;

	let nextPosition = await playlistItemsRepository.nextPosition(playlist.id, tx);
	await playlistItemsRepository.insertManyIgnoringDuplicates(
		missing.map((row) => ({ playlistId: playlist.id, metadataId: row.metadataId, position: nextPosition++, addedAt: row.createdAt })),
		tx,
	);
}

function verificationError(message: string): DomainError {
	return new DomainError("internal", message, { code: "database.watchlist_copy_mismatch" });
}

/** Every profile holds a default list, and each watchlist title is on its profile's list exactly once the copy is faithful. */
async function verifyWatchlistCopied(tx: DatabaseTransaction): Promise<void> {
	const profileCount = await watchlistCopyReader.countProfiles(tx);
	const defaultCount = await watchlistCopyReader.countDefaultLists(tx);
	if (profileCount !== defaultCount) {
		throw verificationError(`Default list count ${defaultCount} does not match profile count ${profileCount}`);
	}

	const sourceCounts = await watchlistCopyReader.countWatchlistByProfile(tx);
	const copiedCounts = await watchlistCopyReader.countCopiedByProfile(tx);
	for (const [profileId, total] of sourceCounts) {
		if (copiedCounts.get(profileId) !== total) {
			throw verificationError(`Watchlist copy for profile ${profileId} holds ${copiedCounts.get(profileId) ?? 0} of ${total} titles`);
		}
	}
}

export const watchlistToDefaultListMigration: DataMigration = {
	id: "watchlist-to-default-list",
	batchSize: 100,
	async runBatch(tx, { batchIndex, batchSize }) {
		const profileIds = await watchlistCopyReader.findProfileIdsPage(tx, batchIndex * batchSize, batchSize);
		for (const profileId of profileIds) {
			await copyProfileWatchlist(tx, profileId);
		}

		return { processed: profileIds.length, hasMore: profileIds.length === batchSize };
	},
	async verify(tx) {
		await verifyWatchlistCopied(tx);
	},
};
