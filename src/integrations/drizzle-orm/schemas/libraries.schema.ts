import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { idColumn, tableRef, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";

const metadataStorageModes = ["database", "sidecar", "database_and_sidecar"] as const;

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
		// Per-library metadata language override (ISO code like "pl" or "en-US");
		// NULL = providers use their own configured language.
		metadataLanguage: text("metadata_language"),

		...timestampColumns,
	},
	(t) => [
		uniqueIndex("libraries_unique").on(t.name, t.type),
		check("libraries_type_check", sql`${t.type} IN ('movies', 'tv_shows', 'local_videos')`),
		check("libraries_metadata_storage_mode_check", sql`${t.metadataStorageMode} IN ('database', 'sidecar', 'database_and_sidecar')`),
		check("libraries_sidecar_flavor_check", sql`${t.sidecarFlavor} IN ('reelvault', 'kodi')`),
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
	],
);
