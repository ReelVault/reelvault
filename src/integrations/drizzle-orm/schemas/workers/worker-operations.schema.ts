import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { SCAN_PHASES } from "@/integrations/drizzle-orm/constants/scan-progress.constants";
import { idColumn, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";

export const workerOperations = sqliteTable(
	"worker_operations",
	{
		id: idColumn,
		type: text("type").notNull(),
		status: text("status", { enum: ["pending", "running", "completed", "failed", "cancelled"] })
			.notNull()
			.default("pending"),
		referenceType: text("reference_type"),
		referenceId: text("reference_id"),
		cancelRequested: integer("cancel_requested", { mode: "boolean" }).notNull().default(false),
		totalItems: integer("total_items").notNull().default(0),
		pendingItems: integer("pending_items").notNull().default(0),
		runningItems: integer("running_items").notNull().default(0),
		completedItems: integer("completed_items").notNull().default(0),
		failedItems: integer("failed_items").notNull().default(0),
		cancelledItems: integer("cancelled_items").notNull().default(0),
		progressPercent: integer("progress_percent"),
		/** Phase and per-file counters of a library scan; NULL/zero for other operation types. */
		scanPhase: text("scan_phase", { enum: SCAN_PHASES }),
		totalFiles: integer("total_files").notNull().default(0),
		analyzedFiles: integer("analyzed_files").notNull().default(0),
		changedFiles: integer("changed_files").notNull().default(0),
		skippedFiles: integer("skipped_files").notNull().default(0),
		failedFiles: integer("failed_files").notNull().default(0),
		error: text("error"),
		startedAt: integer("started_at", { mode: "timestamp" }),
		completedAt: integer("completed_at", { mode: "timestamp" }),
		retentionUntil: integer("retention_until", { mode: "timestamp" }),
		...timestampColumns,
	},
	(table) => [
		// status-only lookups are served by the (status, createdAt) composite.
		index("worker_operations_status_created_idx").on(table.status, table.createdAt),
		// Unfiltered operations list sorts by created_at with the id tiebreaker
		// and no status predicate.
		index("worker_operations_created_id_idx").on(table.createdAt, table.id),
		index("worker_operations_type_status_idx").on(table.type, table.status),
		// findActiveOperationByReference filters on the reference, the operation
		// type and the active statuses, then takes the newest by created_at, id.
		index("worker_operations_reference_type_status_created_idx").on(
			table.referenceType,
			table.referenceId,
			table.type,
			table.status,
			table.createdAt,
			table.id,
		),
		index("worker_operations_retention_idx").on(table.retentionUntil),
	],
);
