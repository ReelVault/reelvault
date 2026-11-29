import type { CreateWatchedHistory } from "@reelvault/sdk/common";
import { and, eq, lt } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { DomainError } from "@/utils/domain.errors";
import { watchedHistory } from "./shared.schema";

/** Total history rows, as a bounded SQL count for the pre-major report. */
export async function countAll(): Promise<number> {
	return await watchedHistory.count();
}

/** Whether the profile has any play of a title, whichever episode or file it was. */
export async function isWatched(profileId: string, metadataId: string): Promise<boolean> {
	const [history] = await databaseFactory
		.getClient()
		.select({ id: schema.watchedHistory.id })
		.from(schema.watchedHistory)
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, schema.watchedHistory.mediaFileId))
		.where(and(eq(schema.watchedHistory.profileId, profileId), eq(schema.mediaFiles.metadataId, metadataId)))
		.limit(1);

	return Boolean(history);
}

/** Records a play that ends now. */
export async function recordPlay(
	{ profileId, mediaFileId, durationWatched, isFullWatch }: CreateWatchedHistory & { profileId: string },
	tx?: DatabaseTransaction,
): Promise<void> {
	await watchedHistory.insert({
		values: {
			profileId,
			mediaFileId,
			durationWatched,
			isFullWatch,
			watchedAt: new Date(),
		},
		tx,
	});
}

/** The finished-viewing shape shared by playback completion and manual entries. */
export interface ViewingRecord {
	profileId: string;
	mediaFileId: string;
	durationWatched: number;
	isFullWatch: boolean;
	watchedAt: Date;
}

/** Records a viewing at an explicit time, returning its id for the audit entry. */
export async function recordViewing(values: ViewingRecord): Promise<string> {
	const [created] = await watchedHistory.insertReturning({ values });
	if (!created) throw new DomainError("internal", "Watched history insert returned no row");

	return created.id;
}

/** Deletes one of the profile's own viewing rows. */
export async function deleteViewing(profileId: string, historyId: string): Promise<boolean> {
	const rows = await watchedHistory.deleteReturning({
		where: and(eq(schema.watchedHistory.id, historyId), eq(schema.watchedHistory.profileId, profileId)),
	});

	return rows.length > 0;
}

/** Records many plays that end now in one insert (bulk "mark watched"). */
export async function recordPlays(inputs: Array<CreateWatchedHistory & { profileId: string }>, tx?: DatabaseTransaction): Promise<void> {
	if (inputs.length === 0) return;

	const now = new Date();
	await watchedHistory.insert({
		values: inputs.map((input) => ({
			profileId: input.profileId,
			mediaFileId: input.mediaFileId,
			durationWatched: input.durationWatched,
			isFullWatch: input.isFullWatch,
			watchedAt: now,
		})),
		tx,
	});
}

export async function clearForProfile(profileId: string, tx?: DatabaseTransaction): Promise<void> {
	await watchedHistory.delete({ where: eq(schema.watchedHistory.profileId, profileId), tx });
}

/** Deletes plays that ended before `cutoff`. Returns how many were deleted. */
export async function pruneOlderThan(cutoff: Date): Promise<number> {
	const result = await databaseFactory.getClient().delete(schema.watchedHistory).where(lt(schema.watchedHistory.watchedAt, cutoff));

	return result.changes;
}
