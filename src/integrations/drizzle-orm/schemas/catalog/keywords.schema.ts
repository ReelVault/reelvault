import { index, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { idColumn, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { createProviderJunction } from "@/integrations/drizzle-orm/utils/junction.utils";

export const keywords = sqliteTable(
	"keywords",
	{
		id: idColumn,
		stableKey: text("stable_key").notNull(),

		name: text("name").notNull(),

		...timestampColumns,
	},
	(t) => [
		uniqueIndex("keywords_unique").on(t.name),
		uniqueIndex("keywords_stable_key_idx").on(t.stableKey),
		// The name sort rides the unique index; the timestamp sorts expose the
		// id tiebreaker, so each needs its own composite.
		index("keywords_created_id_idx").on(t.createdAt, t.id),
		index("keywords_updated_id_idx").on(t.updatedAt, t.id),
	],
);

export const keywordProviders = createProviderJunction("keyword_providers", "keywordId", () => keywords.id);
