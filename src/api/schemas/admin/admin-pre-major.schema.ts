import type { TSchema } from "@sinclair/typebox";
import { t } from "elysia";

const ChecklistItemStatusSchema = t.Union([t.Literal("ok"), t.Literal("blocked")]);

function ChecklistItemSchema<TCode extends string, TDetails extends TSchema>(code: TCode, details: TDetails) {
	return t.Object({ code: t.Literal(code), status: ChecklistItemStatusSchema, details });
}

/** Read-only pre-major readiness report. Item codes and blocking reasons are stable API values. */
export const AdminPreMajorChecklistSchema = t.Object({
	ready: t.Boolean(),
	blockingReasons: t.Array(t.String()),
	items: t.Object({
		backup: ChecklistItemSchema(
			"backup",
			t.Object({
				lastVerifiedAt: t.Union([t.String(), t.Null()]),
				ageHours: t.Union([t.Integer(), t.Null()]),
				maxAgeHours: t.Integer(),
				validBackups: t.Integer(),
			}),
		),
		activeStreams: ChecklistItemSchema("active_streams", t.Object({ count: t.Integer() })),
		pendingMigrations: ChecklistItemSchema("pending_migrations", t.Object({ count: t.Integer() })),
		watchedHistory: ChecklistItemSchema("watched_history", t.Object({ count: t.Integer() })),
		counts: ChecklistItemSchema("counts", t.Object({ libraries: t.Integer(), mediaFiles: t.Integer(), titles: t.Integer() })),
		diskSpace: ChecklistItemSchema(
			"disk_space",
			t.Union([t.Null(), t.Object({ usedGb: t.Number(), totalGb: t.Number(), percent: t.Number() })]),
		),
	}),
});
