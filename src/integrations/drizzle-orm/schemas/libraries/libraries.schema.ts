import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { idColumn, nullableTableRef, tableRef, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { images } from "@/integrations/drizzle-orm/schemas/images/images.schema";

const metadataStorageModes = ["database", "sidecar", "database_and_sidecar"] as const;
const trickplayStorageModes = ["global", "sidecar"] as const;
const subtitleStorageModes = ["global", "sidecar"] as const;
const downloadsPolicyModes = ["inherit", "enabled", "disabled"] as const;
const metadataRefreshPolicies = ["inherit", "auto", "manual", "never"] as const;
const recognitionStrategies = ["inherit", "auto", "movies_first", "series_first", "name_only"] as const;
const artworkPolicies = ["inherit", "download", "local_only", "none"] as const;

export const libraries = sqliteTable(
	"libraries",
	{
		id: idColumn,

		name: text("name").notNull(),
		type: text("type", { enum: ["movies", "tv_shows", "local_videos"] }).notNull(),
		// Position in the administrator's library order; ties fall back to name.
		sortOrder: integer("sort_order").notNull().default(0),
		// Optional image shown in navigation and library lists; any aspect ratio.
		imageId: nullableTableRef("image_id", () => images.id, { onDelete: "set null" }),
		// `lucide:<name>` for a built-in icon, `upload:<iso-timestamp>` for an uploaded file, NULL = the type's default icon.
		icon: text("icon"),
		metadataStorageMode: text("metadata_storage_mode", { enum: metadataStorageModes }).notNull().default("database"),
		sidecarFlavor: text("sidecar_flavor", { enum: ["reelvault", "kodi"] })
			.notNull()
			.default("reelvault"),
		// NULL = inherit the server-wide trickplay.storageMode setting.
		trickplayStorageMode: text("trickplay_storage_mode", { enum: trickplayStorageModes }),
		// NULL = inherit the server-wide trickplay.autoOnRefresh setting.
		trickplayAutoOnRefresh: integer("trickplay_auto_on_refresh", { mode: "boolean" }),
		// NULL = inherit the server-wide streaming.subtitleStorageMode setting.
		subtitleStorageMode: text("subtitle_storage_mode", { enum: subtitleStorageModes }),
		// NULL = inherit the server-wide policy.
		downloadsPolicy: text("downloads_policy", { enum: downloadsPolicyModes }),
		metadataRefreshPolicy: text("metadata_refresh_policy", { enum: metadataRefreshPolicies }),
		recognitionStrategy: text("recognition_strategy", { enum: recognitionStrategies }),
		artworkPolicy: text("artwork_policy", { enum: artworkPolicies }),
		scanIgnorePatterns: text("scan_ignore_patterns"),
		scanMaxDepth: integer("scan_max_depth"),
		nfoLookupDepth: integer("nfo_lookup_depth"),
		nfoCaseInsensitive: integer("nfo_case_insensitive", { mode: "boolean" }),
		// Per-library metadata language override (ISO code like "pl" or "en-US");
		// NULL = providers use their own configured language.
		metadataLanguage: text("metadata_language"),
		// Per-library scan deadline in minutes; NULL or 0 keeps the server default.
		// Bounds mirror SCAN_TIMEOUT_MIN/MAX_MINUTES in the API schema.
		scanTimeoutMinutes: integer("scan_timeout_minutes"),

		...timestampColumns,
	},
	(t) => [
		uniqueIndex("libraries_unique").on(t.name, t.type),
		index("libraries_image_idx").on(t.imageId),
		check("libraries_type_check", sql`${t.type} IN ('movies', 'tv_shows', 'local_videos')`),
		check("libraries_metadata_storage_mode_check", sql`${t.metadataStorageMode} IN ('database', 'sidecar', 'database_and_sidecar')`),
		check("libraries_sidecar_flavor_check", sql`${t.sidecarFlavor} IN ('reelvault', 'kodi')`),
		check(
			"libraries_trickplay_storage_mode_check",
			sql`${t.trickplayStorageMode} IS NULL OR ${t.trickplayStorageMode} IN ('global', 'sidecar')`,
		),
		check(
			"libraries_subtitle_storage_mode_check",
			sql`${t.subtitleStorageMode} IS NULL OR ${t.subtitleStorageMode} IN ('global', 'sidecar')`,
		),
		check(
			"libraries_downloads_policy_check",
			sql`${t.downloadsPolicy} IS NULL OR ${t.downloadsPolicy} IN ('inherit', 'enabled', 'disabled')`,
		),
		check(
			"libraries_metadata_refresh_policy_check",
			sql`${t.metadataRefreshPolicy} IS NULL OR ${t.metadataRefreshPolicy} IN ('inherit', 'auto', 'manual', 'never')`,
		),
		check(
			"libraries_recognition_strategy_check",
			sql`${t.recognitionStrategy} IS NULL OR ${t.recognitionStrategy} IN ('inherit', 'auto', 'movies_first', 'series_first', 'name_only')`,
		),
		check(
			"libraries_artwork_policy_check",
			sql`${t.artworkPolicy} IS NULL OR ${t.artworkPolicy} IN ('inherit', 'download', 'local_only', 'none')`,
		),
		check("libraries_scan_max_depth_check", sql`${t.scanMaxDepth} IS NULL OR (${t.scanMaxDepth} >= 1 AND ${t.scanMaxDepth} <= 64)`),
		check("libraries_nfo_lookup_depth_check", sql`${t.nfoLookupDepth} IS NULL OR (${t.nfoLookupDepth} >= 1 AND ${t.nfoLookupDepth} <= 10)`),
		check(
			"libraries_scan_timeout_minutes_check",
			sql`${t.scanTimeoutMinutes} IS NULL OR (${t.scanTimeoutMinutes} >= 0 AND ${t.scanTimeoutMinutes} <= 1440)`,
		),
	],
);

export const libraryPaths = sqliteTable(
	"library_paths",
	{
		id: idColumn,
		libraryId: tableRef("library_id", () => libraries.id, { onDelete: "cascade" }),
		stableKey: text("stable_key").notNull(),

		path: text("path").notNull(),
		isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
		metadataStorageMode: text("metadata_storage_mode", { enum: metadataStorageModes }),
		trickplayStorageMode: text("trickplay_storage_mode", { enum: trickplayStorageModes }),
		trickplayAutoOnRefresh: integer("trickplay_auto_on_refresh", { mode: "boolean" }),
		subtitleStorageMode: text("subtitle_storage_mode", { enum: subtitleStorageModes }),
		downloadsPolicy: text("downloads_policy", { enum: downloadsPolicyModes }),
		metadataRefreshPolicy: text("metadata_refresh_policy", { enum: metadataRefreshPolicies }),
		recognitionStrategy: text("recognition_strategy", { enum: recognitionStrategies }),
		artworkPolicy: text("artwork_policy", { enum: artworkPolicies }),
		scanIgnorePatterns: text("scan_ignore_patterns"),
		scanMaxDepth: integer("scan_max_depth"),
		nfoLookupDepth: integer("nfo_lookup_depth"),
		nfoCaseInsensitive: integer("nfo_case_insensitive", { mode: "boolean" }),

		...timestampColumns,
	},
	(t) => [
		uniqueIndex("library_paths_unique").on(t.path),
		index("library_paths_library_idx").on(t.libraryId),
		uniqueIndex("library_paths_stable_key_idx").on(t.stableKey),
		check(
			"library_paths_metadata_storage_mode_check",
			sql`${t.metadataStorageMode} IS NULL OR ${t.metadataStorageMode} IN ('database', 'sidecar', 'database_and_sidecar')`,
		),
		check(
			"library_paths_trickplay_storage_mode_check",
			sql`${t.trickplayStorageMode} IS NULL OR ${t.trickplayStorageMode} IN ('global', 'sidecar')`,
		),
		check(
			"library_paths_subtitle_storage_mode_check",
			sql`${t.subtitleStorageMode} IS NULL OR ${t.subtitleStorageMode} IN ('global', 'sidecar')`,
		),
		check(
			"library_paths_downloads_policy_check",
			sql`${t.downloadsPolicy} IS NULL OR ${t.downloadsPolicy} IN ('inherit', 'enabled', 'disabled')`,
		),
		check(
			"library_paths_metadata_refresh_policy_check",
			sql`${t.metadataRefreshPolicy} IS NULL OR ${t.metadataRefreshPolicy} IN ('inherit', 'auto', 'manual', 'never')`,
		),
		check(
			"library_paths_recognition_strategy_check",
			sql`${t.recognitionStrategy} IS NULL OR ${t.recognitionStrategy} IN ('inherit', 'auto', 'movies_first', 'series_first', 'name_only')`,
		),
		check(
			"library_paths_artwork_policy_check",
			sql`${t.artworkPolicy} IS NULL OR ${t.artworkPolicy} IN ('inherit', 'download', 'local_only', 'none')`,
		),
		check("library_paths_scan_max_depth_check", sql`${t.scanMaxDepth} IS NULL OR (${t.scanMaxDepth} >= 1 AND ${t.scanMaxDepth} <= 64)`),
		check(
			"library_paths_nfo_lookup_depth_check",
			sql`${t.nfoLookupDepth} IS NULL OR (${t.nfoLookupDepth} >= 1 AND ${t.nfoLookupDepth} <= 10)`,
		),
	],
);
