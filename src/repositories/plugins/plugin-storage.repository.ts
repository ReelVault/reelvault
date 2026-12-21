import { and, asc, eq, gt, inArray, isNull, lte, min, or, sql, sum } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { filterStartsWith } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import { defineTableAccess } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";

const pluginStorage = defineTableAccess("pluginStorage", { primaryKeyColumn: "pluginId" });
const pluginBlobs = defineTableAccess("pluginBlobs", { primaryKeyColumn: "pluginId" });

export const pluginStorageRepository = {
	table: schema.pluginStorage,

	async find(pluginId: string, key: string): Promise<string | undefined> {
		const [entry] = await databaseFactory
			.getClient()
			.select({ value: pluginStorageRepository.table.value })
			.from(pluginStorageRepository.table)
			.where(and(eq(pluginStorageRepository.table.pluginId, pluginId), eq(pluginStorageRepository.table.key, key)))
			.limit(1);

		return entry?.value;
	},

	/**
	 * One plugin's stored value for `key` plus its key count, in a single
	 * statement. The count rides the fallback arm, which only runs when the key
	 * is missing - the only time the SDK key cap needs it - so an existing key
	 * stays a primary-key point read instead of a scan of the plugin's whole
	 * key set; `keyCount` is 0 when the key exists.
	 */
	async findValueWithKeyCount(pluginId: string, key: string): Promise<{ value: string | undefined; keyCount: number }> {
		const table = pluginStorageRepository.table;
		const [row] = await databaseFactory
			.getClient()
			.select({ value: sql<string | null>`${table.value}`.as("value"), keyCount: sql<number>`0`.as("keyCount") })
			.from(table)
			.where(and(eq(table.pluginId, pluginId), eq(table.key, key)))
			.unionAll(
				databaseFactory
					.getClient()
					.select({
						value: sql<string | null>`null`.as("value"),
						keyCount: sql<number>`(select count(*) from ${table} where ${table.pluginId} = ${pluginId})`.as("keyCount"),
					})
					.from(sql`(SELECT 1)`)
					.where(sql`not exists (select 1 from ${table} where ${table.pluginId} = ${pluginId} and ${table.key} = ${key})`),
			);

		return { value: row?.value ?? undefined, keyCount: row?.keyCount ?? 0 };
	},

	/** UTF-8 bytes of every key-value entry of one plugin, for its manifest storage quota. */
	async sumValueBytesByPlugin(pluginId: string, tx?: DatabaseTransaction): Promise<number> {
		const [row] = await databaseFactory
			.getClient({ tx })
			.select({ totalBytes: sql<number>`coalesce(sum(length(cast(${pluginStorageRepository.table.value} as blob))), 0)`.mapWith(Number) })
			.from(pluginStorageRepository.table)
			.where(eq(pluginStorageRepository.table.pluginId, pluginId));

		return row?.totalBytes ?? 0;
	},

	async set(pluginId: string, key: string, value: string): Promise<void> {
		await pluginStorage.upsert({
			values: { pluginId, key, value },
			target: [pluginStorage.table.pluginId, pluginStorage.table.key],
			set: { value, updatedAt: new Date() },
		});
	},

	async delete(pluginId: string, key: string): Promise<void> {
		await databaseFactory
			.getClient()
			.delete(pluginStorageRepository.table)
			.where(and(eq(pluginStorageRepository.table.pluginId, pluginId), eq(pluginStorageRepository.table.key, key)));
	},

	async deleteForPlugin(pluginId: string): Promise<void> {
		await databaseFactory.getClient().delete(pluginStorageRepository.table).where(eq(pluginStorageRepository.table.pluginId, pluginId));
	},

	/**
	 * The keys of one plugin, optionally narrowed to a prefix and capped — the
	 * filter and the limit belong in the query, so a plugin with a large store
	 * does not materialize every key to hand back the first page of them.
	 */
	async findKeysByPlugin(pluginId: string, options?: { prefix?: string | undefined; limit?: number | undefined }): Promise<string[]> {
		const rows = await databaseFactory
			.getClient()
			.select({ key: pluginStorageRepository.table.key })
			.from(pluginStorageRepository.table)
			.where(
				and(
					eq(pluginStorageRepository.table.pluginId, pluginId),
					options?.prefix ? filterStartsWith(pluginStorageRepository.table.key, options.prefix) : undefined,
				),
			)
			.orderBy(asc(pluginStorageRepository.table.key))
			.limit(options?.limit ?? -1);

		return rows.map((row) => row.key);
	},
};

export const pluginBlobsRepository = {
	table: schema.pluginBlobs,

	async find(pluginId: string, key: string, tx?: DatabaseTransaction) {
		const [entry] = await databaseFactory
			.getClient({ tx })
			.select()
			.from(pluginBlobsRepository.table)
			.where(and(eq(pluginBlobsRepository.table.pluginId, pluginId), eq(pluginBlobsRepository.table.key, key)))
			.limit(1);

		return entry;
	},

	async findByStorageKey(storageKey: string) {
		const [entry] = await databaseFactory
			.getClient()
			.select()
			.from(pluginBlobsRepository.table)
			.where(eq(pluginBlobsRepository.table.storageKey, storageKey))
			.limit(1);

		return entry;
	},

	async findByPlugin(pluginId: string, options?: { tx?: DatabaseTransaction | undefined; afterKey?: string | undefined; limit?: number }) {
		const conditions = [eq(pluginBlobsRepository.table.pluginId, pluginId)];
		if (options?.afterKey) conditions.push(gt(pluginBlobsRepository.table.key, options.afterKey));

		const query = databaseFactory
			.getClient({ tx: options?.tx })
			.select()
			.from(pluginBlobsRepository.table)
			.where(and(...conditions))
			.orderBy(asc(pluginBlobsRepository.table.key));

		if (options?.limit === undefined) return await query;

		return await query.limit(options.limit);
	},

	async deleteByKeys(pluginId: string, keys: string[]): Promise<void> {
		if (keys.length === 0) return;

		await databaseFactory
			.getClient()
			.delete(pluginBlobsRepository.table)
			.where(and(eq(pluginBlobsRepository.table.pluginId, pluginId), inArray(pluginBlobsRepository.table.key, keys)));
	},

	async sumSizeByPlugin(pluginId: string, tx?: DatabaseTransaction): Promise<number> {
		// Expired blobs are purged lazily (purgeExpired) — they must not count
		// against the quota while they still exist on disk only nominally.
		const now = new Date();
		const [result] = await databaseFactory
			.getClient({ tx })
			.select({ totalSize: sum(pluginBlobsRepository.table.size) })
			.from(pluginBlobsRepository.table)
			.where(
				and(
					eq(pluginBlobsRepository.table.pluginId, pluginId),
					or(isNull(pluginBlobsRepository.table.expiresAt), gt(pluginBlobsRepository.table.expiresAt, now)),
				),
			);

		return Number(result?.totalSize ?? 0);
	},

	/**
	 * Live-blob bytes plus the earliest live expiry, in the same pass as `sumSizeByPlugin`:
	 * a cached byte total stays true only until that expiry, when its blob leaves the sum.
	 */
	async sumSizeAndEarliestExpiryByPlugin(
		pluginId: string,
		tx?: DatabaseTransaction,
	): Promise<{ totalSize: number; earliestExpiry: Date | null }> {
		const now = new Date();
		const [result] = await databaseFactory
			.getClient({ tx })
			.select({ totalSize: sum(pluginBlobsRepository.table.size), earliestExpiry: min(pluginBlobsRepository.table.expiresAt) })
			.from(pluginBlobsRepository.table)
			.where(
				and(
					eq(pluginBlobsRepository.table.pluginId, pluginId),
					or(isNull(pluginBlobsRepository.table.expiresAt), gt(pluginBlobsRepository.table.expiresAt, now)),
				),
			);

		return { totalSize: Number(result?.totalSize ?? 0), earliestExpiry: result?.earliestExpiry ?? null };
	},

	async findExpired(now: Date, limit?: number) {
		const query = databaseFactory
			.getClient()
			.select()
			.from(pluginBlobsRepository.table)
			.where(lte(pluginBlobsRepository.table.expiresAt, now))
			.orderBy(asc(pluginBlobsRepository.table.expiresAt));

		if (limit === undefined) return await query;

		return await query.limit(limit);
	},

	async set(values: typeof schema.pluginBlobs.$inferInsert, tx?: DatabaseTransaction): Promise<void> {
		await pluginBlobs.upsert({
			values,
			target: [pluginBlobs.table.pluginId, pluginBlobs.table.key],
			set: {
				storageKey: values.storageKey,
				contentType: values.contentType,
				size: values.size,
				expiresAt: values.expiresAt,
				createdAt: values.createdAt,
				updatedAt: new Date(),
			},
			tx,
		});
	},

	async delete(pluginId: string, key: string, tx?: DatabaseTransaction): Promise<void> {
		await databaseFactory
			.getClient({ tx })
			.delete(pluginBlobsRepository.table)
			.where(and(eq(pluginBlobsRepository.table.pluginId, pluginId), eq(pluginBlobsRepository.table.key, key)));
	},
};
