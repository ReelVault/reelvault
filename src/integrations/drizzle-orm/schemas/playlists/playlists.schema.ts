import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { idColumn, tableRef, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { profiles } from "@/integrations/drizzle-orm/schemas/users/profiles.schema";

/**
 * A named list owned by one profile; sharing between profiles is not supported. Deleting the profile deletes
 * its playlists. Deleting a playlist removes only its items: the titles they referred to stay in the library.
 * The per-profile count limit is enforced by the service, not by the schema.
 *
 * `kind = 'watchlist'` is the profile's one system default list: always present, never deletable, with no
 * stored name (`name` is null) and no item cap. The partial unique index keeps it to one per profile.
 * `autoRemoveWatched` drops a title from this list once the profile has watched it.
 */
export const playlists = sqliteTable(
	"playlists",
	{
		id: idColumn,
		profileId: tableRef("profile_id", () => profiles.id, { onDelete: "cascade" }),
		kind: text("kind", { enum: ["watchlist", "custom"] })
			.notNull()
			.default("custom"),
		name: text("name"),
		description: text("description"),
		autoRemoveWatched: integer("auto_remove_watched", { mode: "boolean" }).notNull().default(true),

		...timestampColumns,
	},
	(t) => [
		index("playlists_profile_created_idx").on(t.profileId, t.createdAt, t.id),
		uniqueIndex("playlists_profile_default_unique")
			.on(t.profileId)
			.where(sql`${t.kind} = 'watchlist'`),
	],
);
