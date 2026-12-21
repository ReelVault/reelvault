import { index, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { namedEntityImageColumns, namedEntityImageIndexes, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { images } from "@/integrations/drizzle-orm/schemas/images/images.schema";
import { createProviderJunction } from "@/integrations/drizzle-orm/utils/junction.utils";

export const companies = sqliteTable(
	"companies",
	{
		...namedEntityImageColumns(() => images.id),

		name: text("name").notNull(),
		originalName: text("original_name"),

		...timestampColumns,
	},
	(t) => [
		uniqueIndex("companies_unique").on(t.name),
		// The name sort rides the unique index; the timestamp sorts expose the
		// id tiebreaker, so each needs its own composite.
		index("companies_created_id_idx").on(t.createdAt, t.id),
		index("companies_updated_id_idx").on(t.updatedAt, t.id),
		...namedEntityImageIndexes("companies", t),
	],
);

export const companyProviders = createProviderJunction("company_providers", "companyId", () => companies.id);
