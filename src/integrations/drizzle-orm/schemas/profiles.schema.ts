import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { idColumn, tableRef, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { users } from "./auth.schema";

export const profiles = sqliteTable(
	"profiles",
	{
		id: idColumn,
		userId: tableRef("userId", () => users.id, { onDelete: "cascade" }),

		name: text("name").notNull(),
		avatarUrl: text("avatar_url"),
		pin: text("pin"),
		kids: integer("kids", { mode: "boolean" }).notNull().default(false),
		// Generic profile restrictions: Kids is only a preset of these columns.
		ratingCeiling: text("rating_ceiling"),
		blockPlayback: integer("block_playback", { mode: "boolean" }).notNull().default(false),
		blockProfileCreation: integer("block_profile_creation", { mode: "boolean" }).notNull().default(false),

		...timestampColumns,
	},
	(t) => [
		uniqueIndex("profiles_unique").on(t.name, t.userId),
		index("profiles_user_idx").on(t.userId),
		check(
			"profiles_rating_ceiling_check",
			sql`${t.ratingCeiling} IS NULL OR ${t.ratingCeiling} IN ('G', 'PG', 'PG-13', 'R', 'NC-17', 'TV-Y', 'TV-Y7', 'TV-G', 'TV-PG', 'TV-14', 'TV-MA', 'unrestricted')`,
		),
	],
);
