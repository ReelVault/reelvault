import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { idColumn, tableRef, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { metadata } from "@/integrations/drizzle-orm/schemas/catalog/metadata.schema";
import { mediaFiles } from "@/integrations/drizzle-orm/schemas/media/media-files.schema";
import { profiles } from "@/integrations/drizzle-orm/schemas/users/profiles.schema";

/**
 * One row per terminal playback transition. Heartbeats never write here: they
 * save progress, and only a stop or completion adds an event.
 */
export const playbackEvents = sqliteTable(
	"playback_events",
	{
		id: idColumn,
		profileId: tableRef("profile_id", () => profiles.id, { onDelete: "cascade" }),
		mediaFileId: tableRef("media_file_id", () => mediaFiles.id, { onDelete: "cascade" }),
		metadataId: tableRef("metadata_id", () => metadata.id, { onDelete: "cascade" }),

		sessionId: text("session_id").notNull(),
		eventKind: text("event_kind").notNull(),
		position: integer("position").notNull().default(0),
		duration: integer("duration").notNull().default(0),
		isAutomated: integer("is_automated", { mode: "boolean" }).notNull().default(false),

		...timestampColumns,
	},
	(t) => [
		// History/export pages read by profile and by title, newest first; the id
		// keeps the (created_at, id) keyset seek and retention prune on the index.
		index("playback_events_profile_created_idx").on(t.profileId, t.createdAt, t.id),
		index("playback_events_metadata_created_idx").on(t.metadataId, t.createdAt, t.id),
		index("playback_events_media_file_idx").on(t.mediaFileId),
		// The retention sweep seeks old rows by created_at in bounded batches.
		index("playback_events_created_idx").on(t.createdAt, t.id),
		// A session ends once: it carries at most one terminal (stop/complete) event.
		uniqueIndex("playback_events_session_terminal_uidx")
			.on(t.sessionId)
			.where(sql`${t.eventKind} in ('stop', 'complete')`),
		check("playback_events_values_check", sql`${t.position} >= 0 AND ${t.duration} >= 0`),
		check("playback_events_kind_check", sql`${t.eventKind} in ('start', 'pause', 'resume', 'stop', 'complete')`),
	],
);
