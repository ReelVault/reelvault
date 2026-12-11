import { index, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { idColumn, tableRef, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { profiles } from "@/integrations/drizzle-orm/schemas/users/profiles.schema";

/**
 * A named list owned by one profile; sharing between profiles is not supported. Deleting the profile deletes
 * its playlists. Deleting a playlist removes only its items: the titles they referred to stay in the library.
 * The per-profile count limit is enforced by the service, not by the schema.
 */
export const playlists = sqliteTable(
	"playlists",
	{
		id: idColumn,
		profileId: tableRef("profile_id", () => profiles.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		description: text("description"),

		...timestampColumns,
	},
	(t) => [index("playlists_profile_created_idx").on(t.profileId, t.createdAt, t.id)],
);
