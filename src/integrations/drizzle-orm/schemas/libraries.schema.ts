import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { idColumn, tableRef, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";

const metadataStorageModes = ["database", "sidecar", "database_and_sidecar"] as const;
const trickplayStorageModes = ["global", "sidecar"] as const;
const subtitleStorageModes = ["global", "sidecar"] as const;

export const libraries = sqliteTable(
	"libraries",
	{
		id: idColumn,

		name: text("name").notNull(),
		type: text("type", { enum: ["movies", "tv_shows", "local_videos"] }).notNull(),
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
	],
);
