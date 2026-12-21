import type { CreateWatchedHistory } from "@reelvault/sdk/common";
import { and, eq, gte, inArray, lt } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { pruneBefore } from "@/integrations/drizzle-orm/query/table-access/prune.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { utcDayBounds } from "@/utils/time/time.utils";

import { watchedHistory } from "./watched-history-access.utils";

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
			isManual: false,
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

export interface RecordedViewing {
	id: string;
	created: boolean;
}

export interface AdoptedViewingRecord extends ViewingRecord {
	readonly id: string;
	readonly isManual: boolean;
	readonly createdAt: Date;
	readonly updatedAt: Date;
}

/** Inserts a viewing with its original manual flag and timestamps; collisions are reported by the caller's plan, never merged here. */
export async function insertAdoptedViewing(values: AdoptedViewingRecord, tx?: DatabaseTransaction): Promise<boolean> {
	const [created] = await databaseFactory
		.getClient({ tx })
		.insert(schema.watchedHistory)
		.values(values)
		.onConflictDoNothing()
		.returning({ id: schema.watchedHistory.id });

	return created !== undefined;
}

/**
 * Records a viewing at an explicit time. The partial unique index on
 * (profile, file, UTC day) settles concurrent duplicates: the loser gets the
 * existing row back instead of a second insert.
 */
export async function recordViewing(values: ViewingRecord, tx?: DatabaseTransaction): Promise<RecordedViewing> {
	const client = databaseFactory.getClient({ tx });
	const [created] = await client
		.insert(schema.watchedHistory)
		.values({ ...values, isManual: true })
		.onConflictDoNothing()
		.returning({ id: schema.watchedHistory.id });
	if (created) return { id: created.id, created: true };

	const { start, end } = utcDayBounds(values.watchedAt);
	const [existing] = await client
		.select({ id: schema.watchedHistory.id })
		.from(schema.watchedHistory)
		.where(
			and(
				eq(schema.watchedHistory.profileId, values.profileId),
				eq(schema.watchedHistory.mediaFileId, values.mediaFileId),
				eq(schema.watchedHistory.isManual, true),
				gte(schema.watchedHistory.watchedAt, start),
				lt(schema.watchedHistory.watchedAt, end),
			),
		)
		.limit(1);
	if (!existing)
		throw new DomainError("internal", "Watched history insert conflicted without a row", { code: "history.entry.conflict_without_row" });

	return { id: existing.id, created: false };
}

/** Deletes one of the profile's own viewing rows. */
export async function deleteViewing(profileId: string, historyId: string): Promise<boolean> {
	const rows = await watchedHistory.deleteReturning({
		where: and(eq(schema.watchedHistory.id, historyId), eq(schema.watchedHistory.profileId, profileId)),
	});

	return rows.length > 0;
}

/** Deletes every listed viewing of a profile in one statement, for bulk title unwatch. */
export async function deleteViewings(profileId: string, historyIds: readonly string[], tx?: DatabaseTransaction): Promise<number> {
	if (historyIds.length === 0) return 0;

	const rows = await watchedHistory.deleteReturning({
		where: and(eq(schema.watchedHistory.profileId, profileId), inArray(schema.watchedHistory.id, [...historyIds])),
		tx,
	});

	return rows.length;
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

/** Deletes plays that ended before `cutoff` in bounded batches. Returns how many were deleted. */
export async function pruneOlderThan(cutoff: Date, batchSize?: number): Promise<number> {
	return await pruneBefore({
		table: schema.watchedHistory,
		column: schema.watchedHistory.watchedAt,
		idColumn: schema.watchedHistory.id,
		cutoff,
		batchSize,
	});
}
