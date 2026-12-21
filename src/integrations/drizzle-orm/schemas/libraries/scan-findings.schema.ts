import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { SCAN_FINDING_REASONS, SCAN_FINDING_SOURCES } from "@/integrations/drizzle-orm/constants/scan-findings.constants";
import { nullableTableRef, tableRef, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { mediaFiles } from "@/integrations/drizzle-orm/schemas/media/media-files.schema";

import { libraries } from "./libraries.schema";

/**
 * The curation queue: files that need an administrator's attention. `scan` rows are
 * files a scan could not ingest; `audit` rows are imported files whose metadata match
 * looks wrong; `decode` rows are files FFmpeg reported decode errors for. One row per
 * path and source, so a file can be both suspect and broken. `detail` holds the
 * source's JSON payload (the audit's reasons, FFmpeg's messages). `ignoredAt` set means
 * an admin dismissed the finding: it leaves the active list until restored, and later
 * runs keep it. Server-internal bookkeeping, kept out of the public SDK contract
 * (`database-schema-parity.test.ts` mirrors every table column).
 */
export const scanFindings = sqliteTable(
	"scan_findings",
	{
		libraryId: tableRef("library_id", () => libraries.id, { onDelete: "cascade" }),
		filePath: text("file_path").notNull(),
		fileName: text("file_name").notNull(),
		source: text("source", { enum: SCAN_FINDING_SOURCES }).notNull().default("scan"),
		reason: text("reason", { enum: SCAN_FINDING_REASONS }).notNull(),
		mediaFileId: nullableTableRef("media_file_id", () => mediaFiles.id, { onDelete: "cascade" }),
		detail: text("detail"),
		ignoredAt: integer("ignored_at", { mode: "timestamp" }),
		...timestampColumns,
	},
	(table) => [
		primaryKey({ columns: [table.libraryId, table.filePath, table.source] }),
		index("scan_findings_media_file_idx").on(table.mediaFileId),
		index("scan_findings_source_idx").on(table.source, table.ignoredAt),
		check("scan_findings_source_check", sql`${table.source} IN ('scan', 'audit', 'decode')`),
		check(
			"scan_findings_reason_check",
			sql`${table.reason} IN ('recognition_failed', 'type_mismatch', 'no_metadata_match', 'probe_failed', 'suspect_match', 'decode_errors')`,
		),
	],
);
