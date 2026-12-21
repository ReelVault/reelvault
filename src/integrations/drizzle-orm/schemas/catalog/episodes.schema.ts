import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { idColumn, nullableTableRef, tableRef, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { images } from "@/integrations/drizzle-orm/schemas/images/images.schema";
import { createProviderJunction, createRatingsJunction } from "@/integrations/drizzle-orm/utils/junction.utils";

import { seasons } from "./seasons.schema";

export const episodes = sqliteTable(
	"episodes",
	{
		id: idColumn,
		stableKey: text("stable_key").notNull(),
		seasonId: tableRef("season_id", () => seasons.id, { onDelete: "cascade" }),
		imageId: nullableTableRef("image_id", () => images.id, { onDelete: "set null" }),

		episodeType: text("type", { enum: ["regular", "special"] })
			.notNull()
			.default("regular"),
		episodeNumber: integer("episode_number").notNull(),
		/** Provider-supplied absolute (anime-style) episode number; NULL when unknown. */
		absoluteNumber: integer("absolute_number"),
		title: text("title"),
		overview: text("overview"),
		airDate: text("air_date"),

		...timestampColumns,
	},
	(t) => [
		uniqueIndex("episodes_unique").on(t.seasonId, t.episodeType, t.episodeNumber),
		uniqueIndex("episodes_stable_key_idx").on(t.stableKey),
		index("episodes_season_number_idx").on(t.seasonId, t.episodeNumber),
		index("episodes_image_idx").on(t.imageId),
		// The upcoming calendar seeks a date range and orders by (air_date, id);
		// without this it walks every episode of every show and sorts.
		index("episodes_air_date_id_idx").on(t.airDate, t.id),
		// The list page sorts by episode_number and appends the id as a
		// tiebreaker; the composite covers both.
		index("episodes_number_id_idx").on(t.episodeNumber, t.id),
		// Every other exposed sort needs its tiebreaker in the same composite.
		index("episodes_title_id_idx").on(t.title, t.id),
		index("episodes_created_id_idx").on(t.createdAt, t.id),
		index("episodes_updated_id_idx").on(t.updatedAt, t.id),
		check("episodes_type_check", sql`${t.episodeType} IN ('regular', 'special')`),
		check("episodes_number_check", sql`${t.episodeNumber} >= 0`),
	],
);

export const episodeRatings = createRatingsJunction("episode_ratings", "episodeId", "episode_id", () => episodes.id);

export const episodeProviders = createProviderJunction("episode_providers", "episodeId", () => episodes.id);
