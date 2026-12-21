import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { profileMediaFileRefs, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { mediaFiles } from "@/integrations/drizzle-orm/schemas/media/media-files.schema";
import { profiles } from "@/integrations/drizzle-orm/schemas/users/profiles.schema";

export const playbackProgress = sqliteTable(
	"playback_progress",
	{
		...profileMediaFileRefs({ profileId: () => profiles.id, mediaFileId: () => mediaFiles.id }),

		position: integer("position").notNull().default(0),
		duration: integer("duration").notNull().default(0),
		completed: integer("completed", { mode: "boolean" }).notNull().default(false),
		audioStreamIndex: integer("audio_stream_index"),
		subtitleId: text("subtitle_id"),
		// Set when the title is removed from "Continue watching"; new playback (a later updatedAt) brings it back.
		dismissedAt: integer("dismissed_at", { mode: "timestamp" }),

		...timestampColumns,
	},
	(t) => [
		uniqueIndex("playback_progress_profile_media_unique").on(t.profileId, t.mediaFileId),
		index("playback_progress_media_idx").on(t.mediaFileId),
		index("playback_progress_profile_active_idx").on(t.profileId, t.completed, t.updatedAt),
		// Continue-watching orders by updated_at with only profile_id equality —
		// the (profile_id, completed, updated_at) index can't serve that ordering.
		index("playback_progress_profile_updated_idx").on(t.profileId, t.updatedAt),
		// The 1.4.0 watched/in-progress probe joins media files by profile and
		// completion, carrying media_file_id so the join stays a covering seek.
		index("playback_progress_profile_completed_media_idx").on(t.profileId, t.completed, t.mediaFileId),
		check("playback_progress_values_check", sql`${t.position} >= 0 AND ${t.duration} >= 0`),
	],
);
