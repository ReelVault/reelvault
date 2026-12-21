import { index, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { idColumn, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { createProviderJunction } from "@/integrations/drizzle-orm/utils/junction.utils";

export const genres = sqliteTable(
	"genres",
	{
		id: idColumn,
		stableKey: text("stable_key").notNull(),

		name: text("name").notNull(),

		...timestampColumns,
	},
	(t) => [
		uniqueIndex("genres_unique").on(t.name),
		uniqueIndex("genres_stable_key_idx").on(t.stableKey),
		// The name sort rides the unique index; the timestamp sorts expose the
		// id tiebreaker, so each needs its own composite.
		index("genres_created_id_idx").on(t.createdAt, t.id),
		index("genres_updated_id_idx").on(t.updatedAt, t.id),
	],
);

export const genreProviders = createProviderJunction("genre_providers", "genreId", () => genres.id);
