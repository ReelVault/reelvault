import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { idColumn, tableRef, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { notifications } from "@/integrations/drizzle-orm/schemas/notifications/notifications.schema";

/** The buffered item a digest/queue row carries until its window ends; `category` is recomputed from `type` on read. */
export interface NotificationDeliveryPayload {
	id: string;
	userId: string;
	profileId?: string | undefined;
	category: string;
	type: string;
	title: string;
	message: string | null;
	link: string | null;
	data: Record<string, unknown>;
	sourcePluginId?: string | null | undefined;
	itemKey: string;
	label: string;
}

/**
 * One durable delivery attempt schedule for a notification: a push to one device (`target` is the device id), the
 * webhook (`target` is `webhook`), or a delayed digest/queue item (`target` is its buffer group key and
 * `nextAttemptAt` is when its window ends). Rows are written in the same transaction as the notification, so a
 * stored notification never loses its deliveries to a crash; deleting the notification deletes its deliveries.
 * The unique `(notificationId, channel, target)` index makes re-enqueueing a delivery a no-op.
 */
export const notificationDeliveries = sqliteTable(
	"notification_deliveries",
	{
		id: idColumn,
		notificationId: tableRef("notification_id", () => notifications.id, { onDelete: "cascade" }),
		channel: text("channel", { enum: ["push", "webhook", "digest", "queue"] }).notNull(),
		target: text("target").notNull(),
		/** The buffered item snapshot; only digest/queue rows carry one. */
		payload: text("payload", { mode: "json" }).$type<NotificationDeliveryPayload>(),
		attempt: integer("attempt").notNull().default(0),
		nextAttemptAt: integer("next_attempt_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
		status: text("status", { enum: ["pending", "delivered", "failed"] })
			.notNull()
			.default("pending"),
		lastErrorCode: text("last_error_code"),

		...timestampColumns,
	},
	(t) => [
		uniqueIndex("notification_deliveries_channel_unique").on(t.notificationId, t.channel, t.target),
		index("notification_deliveries_status_next_idx").on(t.status, t.nextAttemptAt, t.createdAt, t.id),
		index("notification_deliveries_channel_target_idx").on(t.channel, t.target, t.status, t.createdAt, t.id),
	],
);
