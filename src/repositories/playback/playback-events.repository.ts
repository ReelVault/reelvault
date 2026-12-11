import { and, count as countRows, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { decodeCursor, encodeCursor, keysetWhere } from "@/integrations/drizzle-orm/query/keyset/keyset-cursor.utils";
import { pruneBefore } from "@/integrations/drizzle-orm/query/table-access/prune.utils";

/** The playback transitions recorded for analytics, history export and watch-stats plugins. */
export type PlaybackEventKind = "start" | "pause" | "resume" | "stop" | "complete";

export type PlaybackEvent = typeof schema.playbackEvents.$inferSelect;
export type NewPlaybackEvent = typeof schema.playbackEvents.$inferInsert;

export interface PlaybackEventPageOptions {
	limit?: number | undefined;
	cursor?: string | undefined;
}

export interface PlaybackEventPage {
	data: PlaybackEvent[];
	nextCursor: string | null;
}

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

export async function insert(values: NewPlaybackEvent, tx?: DatabaseTransaction): Promise<void> {
	await databaseFactory.getClient({ tx }).insert(schema.playbackEvents).values(values);
}

/**
 * Inserts a terminal (`stop`/`complete`) event only when the session has none
 * yet: the partial unique index on `session_id` arbitrates in the same
 * statement, so no existence read precedes the insert. Returns whether a row
 * was inserted.
 */
export async function insertTerminalIfAbsent(values: NewPlaybackEvent, tx?: DatabaseTransaction): Promise<boolean> {
	const [row] = await databaseFactory
		.getClient({ tx })
		.insert(schema.playbackEvents)
		.values(values)
		.onConflictDoNothing({
			target: schema.playbackEvents.sessionId,
			where: sql`${schema.playbackEvents.eventKind} in ('stop', 'complete')`,
		})
		.returning({ id: schema.playbackEvents.id });

	return row !== undefined;
}

async function findPage(where: SQL | undefined, options: PlaybackEventPageOptions): Promise<PlaybackEventPage> {
	const limit = Math.min(Math.max(options.limit ?? DEFAULT_PAGE_SIZE, 1), MAX_PAGE_SIZE);
	const decoded = options.cursor ? decodeCursor(options.cursor) : undefined;
	let scopedWhere = where;
	if (decoded) scopedWhere = and(where, keysetWhere(schema.playbackEvents.createdAt, schema.playbackEvents.id, decoded));

	const rows = await databaseFactory
		.getClient()
		.select()
		.from(schema.playbackEvents)
		.where(scopedWhere)
		.orderBy(desc(schema.playbackEvents.createdAt), desc(schema.playbackEvents.id))
		.limit(limit + 1);

	const hasMore = rows.length > limit;
	const data = hasMore ? rows.slice(0, limit) : rows;
	const last = data.at(-1);

	return {
		data,
		nextCursor: hasMore && last ? encodeCursor({ createdAt: last.createdAt.getTime(), id: last.id }) : null,
	};
}

/** Newest events of one profile, for the future history export. */
export async function listByProfile(profileId: string, options: PlaybackEventPageOptions = {}): Promise<PlaybackEventPage> {
	return await findPage(eq(schema.playbackEvents.profileId, profileId), options);
}

/** Newest events of one title, for the future title-page history section. */
export async function listByTitle(metadataId: string, options: PlaybackEventPageOptions = {}): Promise<PlaybackEventPage> {
	return await findPage(eq(schema.playbackEvents.metadataId, metadataId), options);
}

export async function count(): Promise<number> {
	const [row] = await databaseFactory.getClient().select({ value: countRows() }).from(schema.playbackEvents);

	return row?.value ?? 0;
}

/** Whether the session already has its one terminal (stop or complete) event. */
export async function hasTerminalEvent(sessionId: string, tx?: DatabaseTransaction): Promise<boolean> {
	const [row] = await databaseFactory
		.getClient({ tx })
		.select({ id: schema.playbackEvents.id })
		.from(schema.playbackEvents)
		.where(and(eq(schema.playbackEvents.sessionId, sessionId), inArray(schema.playbackEvents.eventKind, ["stop", "complete"])))
		.limit(1);

	return row !== undefined;
}

/** Deletes rows older than `cutoff` in bounded batches, so a long retention sweep never holds a giant write. */
export async function pruneOlderThan(cutoff: Date, batchSize?: number): Promise<number> {
	return await pruneBefore({
		table: schema.playbackEvents,
		column: schema.playbackEvents.createdAt,
		idColumn: schema.playbackEvents.id,
		cutoff,
		batchSize,
	});
}

export const playbackEventsRepository = {
	insert,
	insertTerminalIfAbsent,
	listByProfile,
	listByTitle,
	count,
	hasTerminalEvent,
	pruneOlderThan,
};
