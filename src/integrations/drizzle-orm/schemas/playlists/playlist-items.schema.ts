import { sql } from "drizzle-orm";
import { check, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { idColumn, tableRef } from "@/integrations/drizzle-orm/query/database-helper.utils";

import { playlists } from "./playlists.schema";

/**
 * One title in a playlist. `metadata_id` holds the id of a movie or of an episode. It is deliberately not a
 * foreign key: when the title leaves the library, the item stays and reads as `unavailable` instead of being
 * dropped, so a rescan never shortens a playlist. `position` orders the items of one playlist. It is unique per
 * playlist but need not be contiguous: a removal leaves a gap instead of rewriting the items after it. A title
 * appears at most once per playlist.
 */
export const playlistItems = sqliteTable(
	"playlist_items",
	{
		id: idColumn,
		playlistId: tableRef("playlist_id", () => playlists.id, { onDelete: "cascade" }),
		metadataId: text("metadata_id").notNull(),
		position: integer("position").notNull(),
		addedAt: integer("added_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(t) => [
		uniqueIndex("playlist_items_playlist_position_unique").on(t.playlistId, t.position),
		uniqueIndex("playlist_items_playlist_metadata_unique").on(t.playlistId, t.metadataId),
		check("playlist_items_position_check", sql`${t.position} >= 0`),
	],
);
