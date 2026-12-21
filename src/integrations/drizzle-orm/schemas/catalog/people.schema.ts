import { sql } from "drizzle-orm";
import { check, index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { namedEntityImageColumns, namedEntityImageIndexes, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { images } from "@/integrations/drizzle-orm/schemas/images/images.schema";

export const people = sqliteTable(
	"people",
	{
		...namedEntityImageColumns(() => images.id),

		name: text("name").notNull(),
		biography: text("biography"),
		gender: text("gender", { enum: ["male", "female", "other"] }),

		birthday: text("birthday"),
		knownCredits: integer("known_credits"),

		popularity: real("popularity").notNull().default(0),

		// The single provider this person came from, when any. Local persons have none.
		providerName: text("provider_name"),
		providerExternalId: text("provider_external_id"),

		...timestampColumns,
	},
	(t) => [
		// The list page sorts by name and appends the id as a tiebreaker; the
		// composite covers both.
		index("people_name_id_idx").on(t.name, t.id),
		// createdAt/updatedAt are exposed sorts; the id tiebreaker makes a
		// single-column index leave the last term to a temp B-tree.
		index("people_created_id_idx").on(t.createdAt, t.id),
		index("people_updated_id_idx").on(t.updatedAt, t.id),
		...namedEntityImageIndexes("people", t),
		check("people_gender_check", sql`${t.gender} IS NULL OR ${t.gender} IN ('male', 'female', 'other')`),
		check(
			"people_numeric_values_check",
			sql`(${t.knownCredits} IS NULL OR ${t.knownCredits} >= 0)
					AND ${t.popularity} >= 0`,
		),
		check(
			"people_provider_check",
			sql`(${t.providerName} IS NULL AND ${t.providerExternalId} IS NULL)
					OR (${t.providerName} IS NOT NULL AND ${t.providerExternalId} IS NOT NULL)`,
		),
	],
);
