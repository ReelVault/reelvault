import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, notInArray, or, type SQL, sql } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { withTiebreaker } from "@/integrations/drizzle-orm/query/parsing/sorting.parser";
import { forEachChunked, mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { pruneBefore } from "@/integrations/drizzle-orm/query/table-access/prune.utils";
import { defineRepository, defineTableAccess } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import { DomainError } from "@/utils/errors/domain.errors";

const notifications = defineTableAccess("notifications", {
	primaryKeyColumn: "id",
});

/** Leaves out the notification types a profile has muted; no muted types means no condition at all. */
function excludedTypesWhere(excludedTypes: readonly string[]): SQL | undefined {
	return excludedTypes.length > 0 ? notInArray(schema.notifications.type, [...excludedTypes]) : undefined;
}

function recipientWhere(userId: string, profileId?: string): SQL | undefined {
	if (profileId) {
		return and(
			eq(schema.notifications.userId, userId),
			or(isNull(schema.notifications.profileId), eq(schema.notifications.profileId, profileId)),
		);
	}

	return and(eq(schema.notifications.userId, userId), isNull(schema.notifications.profileId));
}

/** Recipient filter shared by the list and page queries: owner, read state, type and muted types. */
function recipientConditions(input: {
	userId: string;
	profileId?: string | undefined;
	unreadOnly?: boolean | undefined;
	type?: string | undefined;
	excludedTypes?: readonly string[] | undefined;
}): SQL | undefined {
	return and(
		recipientWhere(input.userId, input.profileId),
		input.unreadOnly ? isNull(schema.notifications.readAt) : undefined,
		input.type ? eq(schema.notifications.type, input.type) : undefined,
		excludedTypesWhere(input.excludedTypes ?? []),
	);
}

/** Flips every matching notification to read (or unread), one state only. */
async function setAllRead(where: SQL | undefined, read: boolean): Promise<void> {
	const now = new Date();
	const stateFilter = read ? isNull(schema.notifications.readAt) : isNotNull(schema.notifications.readAt);
	await databaseFactory
		.getClient()
		.update(schema.notifications)
		.set({ readAt: read ? now : null, updatedAt: now })
		.where(and(where, stateFilter));
}

/** Deletes the listed rows that match the filter, in one transaction across chunks; returns how many were removed. */
async function deleteBatch(ids: string[], where: SQL | undefined): Promise<number> {
	if (ids.length === 0) return 0;

	let deleted = 0;
	await databaseFactory.transaction(async (tx) => {
		await forEachChunked(ids, async (idChunk) => {
			const rows = await tx
				.delete(schema.notifications)
				.where(and(inArray(schema.notifications.id, idChunk), where))
				.returning({ id: schema.notifications.id });
			deleted += rows.length;
		});
	});

	return deleted;
}

async function setBatchReadState(ids: string[], where: SQL | undefined, read: boolean): Promise<void> {
	if (ids.length === 0) return;

	const now = new Date();
	const readAt = read ? now : null;
	const stateFilter = read ? isNull(schema.notifications.readAt) : isNotNull(schema.notifications.readAt);
	// One transaction for all chunks — a mid-way failure must not leave half the
	// batch flipped.
	await databaseFactory.transaction(async (tx) => {
		await forEachChunked(ids, (idChunk) =>
			tx
				.update(schema.notifications)
				.set({ readAt, updatedAt: now })
				.where(and(inArray(schema.notifications.id, idChunk), where, stateFilter)),
		);
	});
}

/** Inserts rows and returns only their ids: every caller keeps only the id, so a full-row RETURNING would parse the JSON data and hydrate timestamps for nothing. */
async function insertReturningIds(values: Array<typeof schema.notifications.$inferInsert>, tx?: DatabaseTransaction): Promise<string[]> {
	const rows = await databaseFactory
		.getClient({ tx })
		.insert(schema.notifications)
		.values(values)
		.returning({ id: schema.notifications.id });

	return rows.map((row) => row.id);
}

type NotificationDeliveryInsert = typeof schema.notificationDeliveries.$inferInsert;

/** Inserts delivery rows inside the caller's transaction, ignoring an already-queued `(notification, channel, target)`. */
async function insertDeliveryRows(values: readonly NotificationDeliveryInsert[], tx: DatabaseTransaction): Promise<void> {
	if (values.length === 0) return;

	await forEachChunked(values, async (chunk) => {
		await databaseFactory.getClient({ tx }).insert(schema.notificationDeliveries).values(chunk).onConflictDoNothing();
	});
}

/** Retires the listed pending deliveries inside the caller's transaction (a flushed digest/queue group). */
async function completeDeliveryRows(ids: readonly string[], tx: DatabaseTransaction): Promise<void> {
	if (ids.length === 0) return;

	const now = new Date();
	await forEachChunked(ids, async (idChunk) => {
		await databaseFactory
			.getClient({ tx })
			.update(schema.notificationDeliveries)
			.set({ status: "delivered", attempt: sql`${schema.notificationDeliveries.attempt} + 1`, updatedAt: now })
			.where(and(inArray(schema.notificationDeliveries.id, idChunk), eq(schema.notificationDeliveries.status, "pending")));
	});
}

const overrides = {
	async create(values: typeof schema.notifications.$inferInsert, tx?: DatabaseTransaction): Promise<string> {
		const [id] = await insertReturningIds([values], tx);
		if (!id) throw new DomainError("internal", "Notification was not created", { code: "notifications.create_failed" });

		return id;
	},

	async createBatch(items: Array<typeof schema.notifications.$inferInsert>, tx?: DatabaseTransaction): Promise<string[]> {
		if (items.length === 0) return [];

		// A new-episode fan-out can reach every viewer of a show. Chunk the
		// multi-row INSERT so a large recipient list cannot exceed SQLite's
		// bound-variable limit and lose the whole batch.
		return await mapChunked(items, async (chunkItems) => await insertReturningIds(chunkItems, tx));
	},

	/**
	 * Stores one notification and its delivery rows in a single transaction, so a committed notification
	 * never loses the deliveries a crash between two statements would drop. `completeDeliveryIds` retires
	 * delayed group rows whose flush creates this notification (a digest).
	 */
	async createWithDeliveries(
		values: typeof schema.notifications.$inferInsert,
		deliveries: readonly NotificationDeliveryInsert[],
		completeDeliveryIds: readonly string[] = [],
	): Promise<string> {
		return await databaseFactory.transaction(async (tx) => {
			const [id] = await insertReturningIds([values], tx);
			if (!id) throw new DomainError("internal", "Notification was not created", { code: "notifications.create_failed" });
			await insertDeliveryRows(deliveries, tx);
			await completeDeliveryRows(completeDeliveryIds, tx);

			return id;
		});
	},

	/** The batched form of `createWithDeliveries`: every notification and delivery row commits or none does. */
	async createBatchWithDeliveries(
		items: Array<typeof schema.notifications.$inferInsert>,
		deliveries: readonly NotificationDeliveryInsert[],
	): Promise<string[]> {
		return await databaseFactory.transaction(async (tx) => {
			const ids = await getNotificationsRepository().createBatch(items, tx);
			await insertDeliveryRows(deliveries, tx);

			return ids;
		});
	},

	/**
	 * One profile's muted-notification override per user, for a fan-out addressed to that profile.
	 * One `IN` query per chunk, not one query per recipient; account-level fan-outs skip it entirely.
	 */
	async findMutePreferencesByUserIds(userIds: readonly string[], profileId: string): Promise<Map<string, string>> {
		const result = new Map<string, string>();
		if (userIds.length === 0) return result;

		const rows = await mapChunked(
			[...userIds],
			async (idChunk) =>
				await databaseFactory
					.getClient()
					.select({ userId: schema.profiles.userId, value: schema.profilePreferenceOverrides.value })
					.from(schema.profiles)
					.innerJoin(
						schema.profilePreferenceOverrides,
						and(
							eq(schema.profilePreferenceOverrides.profileId, schema.profiles.id),
							eq(schema.profilePreferenceOverrides.key, "mutedNotificationTypes"),
						),
					)
					.where(and(inArray(schema.profiles.userId, idChunk), eq(schema.profiles.id, profileId))),
		);

		for (const row of rows) result.set(row.userId, row.value);

		return result;
	},

	/**
	 * Muted-notification overrides for many profiles at once, keyed by profile id. One `IN`
	 * query per chunk, not one per recipient; a profile without an override row is absent
	 * from the map, which reads the same as the fixed "" default.
	 */
	async findMutePreferencesByProfileIds(profileIds: readonly string[]): Promise<Map<string, string>> {
		const result = new Map<string, string>();
		if (profileIds.length === 0) return result;

		const rows = await mapChunked(
			[...profileIds],
			async (idChunk) =>
				await databaseFactory
					.getClient()
					.select({ profileId: schema.profilePreferenceOverrides.profileId, value: schema.profilePreferenceOverrides.value })
					.from(schema.profilePreferenceOverrides)
					.where(
						and(
							inArray(schema.profilePreferenceOverrides.profileId, idChunk),
							eq(schema.profilePreferenceOverrides.key, "mutedNotificationTypes"),
						),
					),
		);

		for (const row of rows) result.set(row.profileId, row.value);

		return result;
	},

	async findForRecipient(userId: string, profileId?: string, unreadOnly = false, limit = 50, excludedTypes: readonly string[] = []) {
		const where = recipientConditions({ userId, profileId, unreadOnly, excludedTypes });

		return await databaseFactory
			.getClient()
			.select()
			.from(notifications.table)
			.where(where)
			.orderBy(desc(notifications.table.createdAt))
			.limit(limit);
	},

	/** One page of the recipient's notifications, newest first, with the total of the same filter. */
	async findPageForRecipient({
		userId,
		profileId,
		unreadOnly,
		type,
		excludedTypes = [],
		limit,
		offset,
	}: {
		userId: string;
		profileId?: string | undefined;
		unreadOnly: boolean;
		type?: string | undefined;
		excludedTypes?: readonly string[] | undefined;
		limit: number;
		offset: number;
	}): Promise<{ data: Array<typeof schema.notifications.$inferSelect>; total: number }> {
		const where = recipientConditions({ userId, profileId, unreadOnly, type, excludedTypes });

		return await notifications.findOffsetPage({
			where,
			orderBy: desc(notifications.table.createdAt),
			limit,
			offset,
		});
	},

	/** The page rows of `findPageForRecipient` without its COUNT, for a caller that already knows the total. */
	async findPageRowsForRecipient({
		userId,
		profileId,
		unreadOnly,
		type,
		excludedTypes = [],
		limit,
		offset,
	}: {
		userId: string;
		profileId?: string | undefined;
		unreadOnly: boolean;
		type?: string | undefined;
		excludedTypes?: readonly string[] | undefined;
		limit: number;
		offset: number;
	}): Promise<Array<typeof schema.notifications.$inferSelect>> {
		const where = recipientConditions({ userId, profileId, unreadOnly, type, excludedTypes });

		return await notifications.findMany({
			where,
			orderBy: withTiebreaker(desc(notifications.table.createdAt), notifications.table.id, "desc"),
			limit,
			offset,
		});
	},

	/** The distinct non-null notification types of one recipient (owner + profile rule, as the list), sorted. */
	async findTypesForRecipient(userId: string, profileId?: string): Promise<string[]> {
		const rows = await databaseFactory
			.getClient()
			.selectDistinct({ type: notifications.table.type })
			.from(notifications.table)
			.where(and(recipientWhere(userId, profileId), isNotNull(notifications.table.type)))
			.orderBy(asc(notifications.table.type));

		return rows.map((row) => row.type);
	},

	async countUnread(userId: string, profileId?: string, excludedTypes: readonly string[] = []): Promise<number> {
		const recipient = recipientWhere(userId, profileId);
		return await databaseFactory
			.getClient()
			.$count(notifications.table, and(recipient, isNull(notifications.table.readAt), excludedTypesWhere(excludedTypes)));
	},

	/** Daily-quota check for plugin notifications — notifications created by `pluginId` since `since`. */
	async countCreatedByPluginSince(pluginId: string, since: Date): Promise<number> {
		return await databaseFactory
			.getClient()
			.$count(notifications.table, and(eq(notifications.table.sourcePluginId, pluginId), gte(notifications.table.createdAt, since)));
	},

	/** De-duplication for system notifications carrying `version`/`component` inside their data payload. */
	async existsForVersion(type: string, version: string, component?: string): Promise<boolean> {
		const conditions = [
			eq(notifications.table.type, type),
			sql`json_extract(${notifications.table.data}, '$.version') = ${version}`,
			...(component ? [sql`json_extract(${notifications.table.data}, '$.component') = ${component}`] : []),
		];
		const [result] = await databaseFactory
			.getClient()
			.select({ exists: sql`1` })
			.from(notifications.table)
			.where(and(...conditions))
			.limit(1);

		return result !== undefined;
	},

	async setRead(id: string, where: SQL | undefined, read: boolean): Promise<boolean> {
		const now = new Date();
		const result = await databaseFactory
			.getClient()
			.update(notifications.table)
			.set({ readAt: read ? now : null, updatedAt: now })
			.where(and(eq(notifications.table.id, id), where))
			.returning({ id: notifications.table.id });

		return result.length > 0;
	},

	async markReadForRecipient(id: string, userId: string, profileId?: string): Promise<boolean> {
		return await getNotificationsRepository().setRead(id, recipientWhere(userId, profileId), true);
	},

	async markUnreadForRecipient(id: string, userId: string, profileId?: string): Promise<boolean> {
		return await getNotificationsRepository().setRead(id, recipientWhere(userId, profileId), false);
	},

	/** Flips the given notifications of one recipient; `read` selects the direction. */
	async markBatchForRecipient(ids: string[], userId: string, profileId: string | undefined, read: boolean): Promise<void> {
		await setBatchReadState(ids, recipientWhere(userId, profileId), read);
	},

	/** Flips the recipient's notifications; with `type`, only those of that type. */
	async markAllForRecipient(userId: string, profileId: string | undefined, type: string | undefined, read: boolean): Promise<void> {
		await setAllRead(and(recipientWhere(userId, profileId), type ? eq(schema.notifications.type, type) : undefined), read);
	},

	/** Deletes the given notifications of one recipient; ids that belong to someone else are left alone. */
	async deleteBatchForRecipient(ids: string[], userId: string, profileId?: string): Promise<number> {
		return await deleteBatch(ids, recipientWhere(userId, profileId));
	},

	/** Deletes notifications older than `cutoff` in bounded batches. */
	async pruneOlderThan(cutoff: Date, batchSize?: number): Promise<number> {
		return await pruneBefore({
			table: notifications.table,
			column: notifications.table.createdAt,
			idColumn: notifications.table.id,
			cutoff,
			batchSize,
		});
	},
};

export const notificationsRepository = defineRepository(notifications, overrides);

/** Methods dispatch through the singleton: the lint rule forbids referencing the const before its definition. */
function getNotificationsRepository() {
	return notificationsRepository;
}
