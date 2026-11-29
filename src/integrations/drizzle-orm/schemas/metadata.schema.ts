import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { idColumn, tableRef, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";
import {
	createMetadataEntityJunction,
	createProviderJunction,
	createRatingsJunction,
} from "@/integrations/drizzle-orm/utils/junction.utils";
import { collections } from "./collections.schema";
import { companies } from "./companies.schema";
import { genres } from "./genres.schema";
import { images } from "./images.schema";
import { keywords } from "./keywords.schema";
import { people } from "./people.schema";

export const metadata = sqliteTable(
	"metadata",
	{
		id: idColumn,
		stableKey: text("stable_key").notNull(),
		/** Metadata provider id used as the preferred refresh source. */
		primaryProviderId: text("primary_provider_id"),

		title: text("title").notNull(),
		/** Manual sort override — never written by metadata providers; falls back to `title` when NULL. */
		sortTitle: text("sort_title"),
		/** Episode numbering display/order mode for this series — admin-only, never provider-written. */
		numberingMode: text("numbering_mode", { enum: ["seasonal", "absolute"] }),
		originalTitle: text("original_title"),
		overview: text("overview"),
		tagline: text("tagline"),
		/** Content/advisory rating (e.g. `TV-MA`), distinct from the provider's release `status`. */
		contentRating: text("content_rating"),

		type: text("type", { enum: ["movie", "tv_show"] }).notNull(),
		status: text("status"),

		releaseDate: text("release_date").notNull(), // ISO
		originCountry: text("origin_country"),

		budget: integer("budget"), // USD
		revenue: integer("revenue"), // USD

		popularity: real("popularity").notNull().default(0),
		matchScore: real("match_score"),
		hasMissingTranslation: integer("has_missing_translation", { mode: "boolean" }).notNull().default(false),
		/**
		 * Whether a poster row exists in `metadata_images` for this title, maintained
		 * by the image writers. Poster-only list filters read this flag instead of
		 * running an EXISTS probe per metadata row.
		 */
		hasPoster: integer("has_poster", { mode: "boolean" }).notNull().default(false),
		/**
		 * Canonical provider rating on a 0–10 scale, maintained by the rating
		 * writers from `metadata_ratings`. NULL means the title has no provider
		 * rating. Range filters and rating sorts read this column instead of
		 * probing the rating rows per title.
		 */
		ratingValue: real("rating_value"),
		/**
		 * Latest `media_files.created_at` for this title, maintained by the media-file
		 * writers. NULL means the title has no files. Lists filter on this instead of
		 * running an EXISTS probe per metadata row, and recently-added ranks on the
		 * partial index below instead of scanning every title with a correlated MAX.
		 */
		latestMediaCreatedAt: integer("latest_media_created_at", { mode: "timestamp" }),

		...timestampColumns,
	},
	(t) => [
		uniqueIndex("metadata_unique").on(t.title, t.type, t.releaseDate),
		index("metadata_type_created_idx").on(t.type, t.createdAt),
		uniqueIndex("metadata_stable_key_idx").on(t.stableKey),
		index("metadata_created_id_idx").on(t.createdAt, t.id),
		index("metadata_popularity_created_idx").on(t.popularity, t.createdAt),
		index("metadata_type_popularity_created_idx").on(t.type, t.popularity, t.createdAt),
		index("metadata_type_title_idx").on(t.type, t.title),
		// Typed browse with sortBy=sortTitle previously had no matching index at all
		// (the unfiltered expression index cannot serve a `type` filter).
		index("metadata_type_sort_title_nocase_id_idx").on(t.type, sql`COALESCE(${t.sortTitle}, ${t.title}) COLLATE NOCASE`, t.id),
		index("metadata_type_release_date_idx").on(t.type, t.releaseDate),
		index("metadata_missing_translation_idx").on(t.hasMissingTranslation),
		// `findPage` always appends the primary key as an ORDER BY tiebreaker
		// (`ORDER BY <sortKey>, id`). Single-column indexes cannot satisfy the
		// second term, so SQLite fell back to `USE TEMP B-TREE FOR LAST TERM OF
		// ORDER BY` — sorting the entire filtered set before LIMIT/OFFSET, which
		// grew with catalog size and offset. These composites let the index cover
		// the full ORDER BY, so LIMIT/OFFSET walks the index directly.
		index("metadata_title_id_idx").on(t.title, t.id),
		// Browse-by-letter and sortTitle ordering use COALESCE(sort_title, title)
		// COLLATE NOCASE — this composite covers both the expression sort and the
		// unfiltered variant (the single-column twin was dropped).
		index("metadata_sort_title_nocase_id_idx").on(sql`COALESCE(${t.sortTitle}, ${t.title}) COLLATE NOCASE`, t.id),
		index("metadata_release_date_id_idx").on(t.releaseDate, t.id),
		index("metadata_popularity_id_idx").on(t.popularity, t.id),
		index("metadata_match_score_id_idx").on(t.matchScore, t.id),
		index("metadata_updated_at_id_idx").on(t.updatedAt, t.id),
		// The typed browse (type filter + title sort) needs the id in the index:
		// (type, title) alone leaves the tiebreaker to a temp B-tree.
		index("metadata_type_title_id_idx").on(t.type, t.title, t.id),
		// Poster-filtered lists filter on has_poster and type, then sort by title
		// with id as the tiebreaker; the composite covers the full ORDER BY.
		index("metadata_has_poster_type_title_id_idx").on(t.hasPoster, t.type, t.title, t.id),
		// Rating range filters and sorts append id as the tiebreaker; the composite
		// keeps the whole ORDER BY on the index instead of sorting the filtered set.
		index("metadata_rating_value_id_idx").on(t.ratingValue, t.id),
		// The same for the typed browse sorted by created_at.
		index("metadata_type_created_id_idx").on(t.type, t.createdAt, t.id),
		// Admin dashboard counters scan only these columns.
		index("metadata_admin_stats_idx").on(t.type, t.matchScore, t.hasMissingTranslation),
		// Recently-added ranks by the latest media-file timestamp. Deliberately a
		// full index: a partial `WHERE latest_media_created_at IS NOT NULL` index
		// made SQLite choose it for unfiltered pages and then sort in a temp
		// B-tree (deep offset 6 ms → 29 ms); the full index leaves those pages on
		// the sort-title index while still serving the rank as a covering seek.
		index("metadata_type_latest_media_idx").on(t.type, t.latestMediaCreatedAt, t.id),
		// 1.4.0 year/decade and added-date filters rank by (release_date or
		// latest_media_created_at, title, id). The old single-column indexes left
		// the title/id part of that ORDER BY to a temp B-tree.
		index("metadata_type_release_date_title_id_idx").on(t.type, t.releaseDate, t.title, t.id),
		index("metadata_release_date_title_id_idx").on(t.releaseDate, t.title, t.id),
		index("metadata_type_latest_media_title_id_idx").on(t.type, t.latestMediaCreatedAt, t.title, t.id),
		index("metadata_latest_media_title_id_idx").on(t.latestMediaCreatedAt, t.title, t.id),
		check("metadata_type_check", sql`${t.type} IN ('movie', 'tv_show')`),
		check(
			"metadata_numeric_values_check",
			sql`(${t.budget} IS NULL OR ${t.budget} >= 0)
					AND (${t.revenue} IS NULL OR ${t.revenue} >= 0)
					AND ${t.popularity} >= 0`,
		),
	],
);

export const metadataCollections = sqliteTable(
	"metadata_collections",
	{
		metadataId: tableRef("metadata_id", () => metadata.id, { onDelete: "cascade" }),
		collectionId: tableRef("collection_id", () => collections.id, { onDelete: "cascade" }),

		sortOrder: integer("sort_order").notNull().default(0),
	},
	(t) => [
		primaryKey({ columns: [t.metadataId, t.collectionId] }),
		// collection_id-only lookups (and the FK cascade) are served by the
		// (collection_id, sort_order) composite.
		index("metadata_collections_collection_sort_idx").on(t.collectionId, t.sortOrder),
		// Collection-based recommendations look up metadata ids by collection;
		// carrying both columns makes that relation read covering.
		index("metadata_collections_collection_metadata_idx").on(t.collectionId, t.metadataId),
		// The collectionOrder browse takes MIN(sort_order) per title — the
		// metadata_id side needs its own composite for that lookup.
		index("metadata_collections_metadata_sort_idx").on(t.metadataId, t.sortOrder),
	],
);

export const metadataCompanies = createMetadataEntityJunction(
	"metadata_companies",
	"companyId",
	"company_id",
	() => companies.id,
	() => metadata.id,
);

export const metadataGenres = createMetadataEntityJunction(
	"metadata_genres",
	"genreId",
	"genre_id",
	() => genres.id,
	() => metadata.id,
);

export const metadataKeywords = createMetadataEntityJunction(
	"metadata_keywords",
	"keywordId",
	"keyword_id",
	() => keywords.id,
	() => metadata.id,
);

export const metadataCast = sqliteTable(
	"metadata_cast",
	{
		metadataId: tableRef("metadata_id", () => metadata.id, { onDelete: "cascade" }),
		personId: tableRef("person_id", () => people.id, { onDelete: "cascade" }),

		// Data
		role: text("role").notNull(),
		character: text("character"),
		sortOrder: integer("sort_order").notNull().default(-1),
	},
	(t) => [
		primaryKey({ columns: [t.metadataId, t.personId, t.role] }),
		index("metadata_cast_person_metadata_idx").on(t.personId, t.metadataId),
		// The castOrder browse takes MIN(sort_order) per title — the metadata_id
		// side needs its own composite for that lookup.
		index("metadata_cast_metadata_sort_idx").on(t.metadataId, t.sortOrder),
		check("metadata_cast_sort_order_check", sql`${t.sortOrder} IS NULL OR ${t.sortOrder} >= -1`),
	],
);

export const metadataCrew = sqliteTable(
	"metadata_crew",
	{
		metadataId: tableRef("metadata_id", () => metadata.id, { onDelete: "cascade" }),
		personId: tableRef("person_id", () => people.id, { onDelete: "cascade" }),

		job: text("job").notNull(),
		department: text("department").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.metadataId, t.personId, t.job] }),
		index("metadata_crew_person_metadata_idx").on(t.personId, t.metadataId),
		// The census credits branch selects by job across all titles and the
		// candidate branch selects by job + person; the PK and person index
		// leave job as a residual filter over every credit of those persons.
		index("metadata_crew_job_person_metadata_idx").on(t.job, t.personId, t.metadataId),
	],
);

export const metadataImages = sqliteTable(
	"metadata_images",
	{
		metadataId: tableRef("metadata_id", () => metadata.id, { onDelete: "cascade" }),
		imageId: tableRef("image_id", () => images.id, { onDelete: "cascade" }),

		imageType: text("image_type", {
			enum: ["poster", "backdrop", "logo", "thumbnail"],
		}).notNull(),
	},
	(t) => [primaryKey({ columns: [t.metadataId, t.imageType, t.imageId] }), index("metadata_images_image_idx").on(t.imageId)],
);

export const metadataRatings = createRatingsJunction("metadata_ratings", "metadataId", "metadata_id", () => metadata.id);

export const metadataProviders = createProviderJunction("metadata_providers", "metadataId", () => metadata.id);

export const metadataLockedFields = sqliteTable(
	"metadata_locked_fields",
	{
		metadataId: tableRef("metadata_id", () => metadata.id, { onDelete: "cascade" }),
		field: text("field").notNull(),
	},
	(t) => [primaryKey({ columns: [t.metadataId, t.field] })],
);
