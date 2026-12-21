import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, real, type SQLiteColumn, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { idColumn, tableRef, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { images } from "@/integrations/drizzle-orm/schemas/images/images.schema";
import {
	createMetadataEntityJunction,
	createProviderJunction,
	createRatingsJunction,
} from "@/integrations/drizzle-orm/utils/junction.utils";

import { collections } from "./collections.schema";
import { companies } from "./companies.schema";
import { genres } from "./genres.schema";
import { keywords } from "./keywords.schema";
import { people } from "./people.schema";

/** Value checks on the title row, kept out of the table callback (line budget). */
function metadataChecks(t: { type: SQLiteColumn; budget: SQLiteColumn; revenue: SQLiteColumn; popularity: SQLiteColumn }) {
	return [
		check("metadata_type_check", sql`${t.type} IN ('movie', 'tv_show')`),
		check(
			"metadata_numeric_values_check",
			sql`(${t.budget} IS NULL OR ${t.budget} >= 0)
					AND (${t.revenue} IS NULL OR ${t.revenue} >= 0)
					AND ${t.popularity} >= 0`,
		),
	];
}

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
		/**
		 * Stored folded sort key of `title` (`titleSortKey(title)`), maintained by
		 * the sort-key writer. The title indexes and the title ORDER BY read this
		 * column instead of evaluating the fold expression per row.
		 */
		titleKey: text("title_key"),
		/**
		 * Stored folded sort key of `COALESCE(sort_title, title)`, maintained by
		 * the sort-key writer alongside `titleKey`.
		 */
		sortTitleKey: text("sort_title_key"),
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
		/**
		 * Longest linked file duration in seconds — `MAX(media_files.duration)`
		 * across the title's files, maintained by the media-file writers. NULL
		 * means no linked file has a duration. The runtime sort reads this column
		 * instead of a correlated MAX per title.
		 */
		runtimeSeconds: integer("runtime_seconds"),
		/**
		 * Smallest `library_paths.path` among the libraries holding this title's
		 * media files, maintained by the media-summary and library-path writers.
		 * NULL means no linked file's library has a path. `foldersFirst` orders on
		 * this column (through the expression index below) instead of running the
		 * correlated MIN per row, and a title in several libraries takes the min
		 * path by design.
		 */
		folderPath: text("folder_path"),
		/**
		 * Cast prominence sentinel: `MIN(metadata_cast.sort_order)` with an
		 * unranked (`-1`) minimum mapped to `9999`; `9999` when the title has no
		 * cast. Maintained by the credit writers so the castOrder sort reads one
		 * indexed column instead of a correlated MIN per title.
		 */
		castOrder: integer("cast_order").notNull().default(9999),

		...timestampColumns,
	},
	(t) => [
		uniqueIndex("metadata_unique").on(t.title, t.type, t.releaseDate),
		uniqueIndex("metadata_stable_key_idx").on(t.stableKey),
		// Untyped sortBy=createdAt + id tiebreaker (typed twin: type_created below).
		index("metadata_created_id_idx").on(t.createdAt, t.id),
		// Typed sortBy=popularity: seek the type, sort only id ties — without it the
		// whole type partition sorts per page. The query-plan bench requires this
		// index by name. (The dropped popularity+created_at index was the untyped twin.)
		index("metadata_type_popularity_created_idx").on(t.type, t.popularity, t.createdAt),
		// Typed browse with sortBy=sortTitle previously had no matching index at all
		// (the unfiltered expression index cannot serve a `type` filter). "nocase" in
		// the sort-title index names is historical: the keys are stored folded.
		index("metadata_type_sort_title_nocase_id_idx").on(t.type, t.sortTitleKey, t.id),
		// Filter-only (no sort): the missingTranslation equality filter. The true
		// side is rare, so the seek pays there; the false side walks either way.
		index("metadata_missing_translation_idx").on(t.hasMissingTranslation),
		// `findPage` always appends the primary key as an ORDER BY tiebreaker
		// (`ORDER BY <sortKey>, id`). Single-column indexes cannot satisfy the
		// second term, so SQLite fell back to `USE TEMP B-TREE FOR LAST TERM OF
		// ORDER BY` — sorting the entire filtered set before LIMIT/OFFSET, which
		// grew with catalog size and offset. These composites let the index cover
		// the full ORDER BY, so LIMIT/OFFSET walks the index directly.
		// The trailing latest_media_created_at lets the untyped added-date filter
		// evaluate its range from the index instead of reading every title row.
		index("metadata_title_id_latest_media_idx").on(t.title, t.id, t.latestMediaCreatedAt),
		// sortBy=title orders by the folded key ("Łowca" among the L titles, case ignored);
		// the plain-title index above still serves the prefix search and exact lookups.
		index("metadata_title_key_id_latest_media_idx").on(t.titleKey, t.id, t.latestMediaCreatedAt),
		// Browse-by-letter and sortTitle ordering use the stored
		// COALESCE(sort_title, title) key — this composite covers both the
		// sort and the unfiltered variant (the single-column twin was dropped).
		index("metadata_sort_title_nocase_id_idx").on(t.sortTitleKey, t.id),
		// sortBy=releaseDate with the id tiebreaker; the year/decade/releaseDate
		// range filters seek its prefix.
		index("metadata_release_date_id_idx").on(t.releaseDate, t.id),
		// Untyped sortBy=popularity / matchScore / updatedAt, each with the id
		// tiebreaker; matchScore also serves the min/maxMatchScore range filters.
		// Public sort keys — replays that never request them select no plan here.
		index("metadata_popularity_id_idx").on(t.popularity, t.id),
		index("metadata_match_score_id_idx").on(t.matchScore, t.id),
		index("metadata_updated_at_id_idx").on(t.updatedAt, t.id),
		// The typed browse (type filter + title sort) needs the id in the index:
		// (type, title) alone leaves the tiebreaker to a temp B-tree. The trailing
		// latest_media_created_at covers the typed added-date range predicate.
		index("metadata_type_title_id_latest_media_idx").on(t.type, t.titleKey, t.id, t.latestMediaCreatedAt),
		// Poster-filtered lists filter on has_poster and type, then sort by title
		// with id as the tiebreaker; the composite covers the full ORDER BY.
		index("metadata_has_poster_type_title_id_idx").on(t.hasPoster, t.type, t.titleKey, t.id),
		// Without a `type` filter, the index above leaves `type` between the
		// filter and the ORDER BY columns, so SQLite sorts every poster match.
		index("metadata_has_poster_title_id_idx").on(t.hasPoster, t.titleKey, t.id),
		// Rating range filters and sorts append id as the tiebreaker; the composite
		// keeps the whole ORDER BY on the index instead of sorting the filtered set.
		index("metadata_rating_value_id_idx").on(t.ratingValue, t.id),
		// Runtime and castOrder sorts append id as the tiebreaker. The typed twins
		// serve the type-filtered browse; both sorts are public and a missing
		// composite leaves the whole result in a temp B-tree.
		index("metadata_runtime_seconds_id_idx").on(t.runtimeSeconds, t.id),
		index("metadata_cast_order_id_idx").on(t.castOrder, t.id),
		index("metadata_type_runtime_seconds_id_idx").on(t.type, t.runtimeSeconds, t.id),
		index("metadata_type_cast_order_id_idx").on(t.type, t.castOrder, t.id),
		// The same for the typed browse sorted by created_at.
		index("metadata_type_created_id_idx").on(t.type, t.createdAt, t.id),
		// Fallback only: the admin counters normally read the metadata_stats
		// summary; this covering index serves the live aggregate that runs when
		// that summary row is absent, plus the stats rebuild/drift reads, which
		// scan only these columns.
		index("metadata_admin_stats_idx").on(t.type, t.matchScore, t.hasMissingTranslation),
		// Recently-added ranks by the maintained latest media-file stamp. The
		// index is partial on the two catalog types so the untyped added-date
		// filter cannot use it: a latest-first index lets SQLite seek the date
		// range and then sort the matches (a range on the leading column cannot
		// also provide the default `title, id` order). The rank query and the
		// recentlyAdded/addedAt sorts state the type domain explicitly, so the
		// planner can use the index; NULL stamps stay in it and sort last.
		index("metadata_latest_media_id_type_idx")
			.on(t.latestMediaCreatedAt, t.id, t.type)
			.where(sql`${t.type} IN ('movie', 'tv_show')`),
		// Year/decade filters seek the (type?, release_date) prefix; trailing
		// title/id keep the bench-checked (release_date, title, id) order on the
		// index. Production value is the range-prefix seek, not a 3-term ORDER BY.
		index("metadata_type_release_date_title_id_idx").on(t.type, t.releaseDate, t.title, t.id),
		index("metadata_release_date_title_id_idx").on(t.releaseDate, t.title, t.id),
		// No index leads with `latest_media_created_at` for the untyped added-date
		// filter: a date-first index makes SQLite seek the range and then sort
		// every match, because a range on the leading column cannot also provide
		// the default `title, id` order. The title index above already carries
		// that order, so the filter is a bounded scan with no temp B-tree.
		// The scanner's per-file identity probe looks up type+title and falls back
		// to type+original_title; without this, the original-title arm degrades to
		// scanning every title of the type.
		index("metadata_type_original_title_idx").on(t.type, t.originalTitle),
		// status/originCountry are exposed equality filters and the default
		// browse order is title, id; the composite seeks the filter value and
		// walks the index in page order instead of scanning the title index.
		index("metadata_status_title_id_idx").on(t.status, t.titleKey, t.id),
		index("metadata_origin_country_title_id_idx").on(t.originCountry, t.titleKey, t.id),
		// foldersFirst orders by the stored folder path with unknown folders last
		// (`coalesce(folder_path, zeroblob(1))`), then the requested sort (default
		// title_key, id); the expression mirrors the reader's sentinel exactly.
		index("metadata_folders_first_expr_idx").on(sql`coalesce(${t.folderPath}, zeroblob(1))`, t.titleKey, t.id),
		...metadataChecks(t),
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
