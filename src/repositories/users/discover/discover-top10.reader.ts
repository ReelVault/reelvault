import { and, asc, desc, eq, exists, gte, type SQL, sql } from "drizzle-orm";

import { DAY } from "@/config/server/server.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";

export type Top10Window = "week" | "month";
export type Top10Type = "movie" | "tv_show";

/** Completed plays counted in the trailing 7 or 30 days. */
const WINDOW_DAYS: Readonly<Record<Top10Window, number>> = Object.freeze({ week: 7, month: 30 });

export function top10Since(window: Top10Window, nowMs: number): Date {
	return new Date(nowMs - WINDOW_DAYS[window] * DAY);
}

export interface Top10RankRow {
	metadataId: string;
	plays: number;
}

export interface Top10Ranking {
	since: Date;
	rows: Top10RankRow[];
}

/**
 * Server-wide ranking of completed plays. Every profile contributes, but a
 * title is eligible only while an enabled file carries it — the same catalog
 * visibility the other Discover reads use. One grouped query ranks and limits
 * before hydration, so the card read never runs per play.
 */
export async function findTop10Ranking({
	window,
	type,
	limit,
	nowMs = Date.now(),
}: {
	window: Top10Window;
	type?: Top10Type | undefined;
	limit: number;
	nowMs?: number | undefined;
}): Promise<Top10Ranking> {
	const since = top10Since(window, nowMs);
	const client = databaseFactory.getClient();
	const visible = exists(
		client
			.select({ one: sql`1` })
			.from(schema.mediaFiles)
			.where(and(eq(schema.mediaFiles.metadataId, schema.playbackEvents.metadataId), eq(schema.mediaFiles.isEnabled, true))),
	);
	const conditions: SQL[] = [eq(schema.playbackEvents.eventKind, "complete"), gte(schema.playbackEvents.createdAt, since), visible];

	let query = client
		.select({
			metadataId: schema.playbackEvents.metadataId,
			plays: sql<number>`count(*)`.mapWith(Number),
		})
		.from(schema.playbackEvents)
		.innerJoin(schema.metadata, eq(schema.metadata.id, schema.playbackEvents.metadataId))
		.$dynamic();
	if (type === undefined) query = query.where(and(...conditions));
	else query = query.where(and(...conditions, eq(schema.metadata.type, type)));

	const rows = await query
		.groupBy(schema.playbackEvents.metadataId)
		.orderBy(desc(sql`count(*)`), asc(schema.playbackEvents.metadataId))
		.limit(limit);

	return { since, rows };
}
