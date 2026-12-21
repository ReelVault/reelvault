import type { ProviderEntityType } from "@reelvault/sdk/common";
import { inArray, ne } from "drizzle-orm";
import type { AnySQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { excludedColumn } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { createLocalStableKey, createProviderStableKey } from "@/integrations/drizzle-orm/utils/stable-key.utils";
import { toMap } from "@/utils/array/array.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { providersRepository } from "./providers.repository";

export interface NamedProviderEntity {
	id: string;
	name: string;
}

export interface EntityRow {
	id: string;
	stableKey: string;
	name: string;
}

export interface ProviderEntityAssociation<T extends NamedProviderEntity> {
	input: T;
	entityId: string;
	providerId?: string | undefined;
}

/** Callbacks both provider-entity sync entry points hand to the shared pipeline. */
export interface ProviderEntitySyncHandlers<T extends NamedProviderEntity> {
	insertEntities: (items: Array<{ name: string; stableKey: string }>) => Promise<EntityRow[]>;
	persistAssociations: (associations: Array<ProviderEntityAssociation<T>>) => Promise<void>;
}

export async function syncNamedProviderEntities<T extends NamedProviderEntity>({
	items,
	providerName,
	entityType,
	tx,
	insertEntities,
	persistAssociations,
}: {
	items: T[];
	providerName: string;
	entityType: ProviderEntityType;
	tx?: DatabaseTransaction | undefined;
} & ProviderEntitySyncHandlers<T>): Promise<void> {
	if (items.length === 0) return;

	const uniqueProviderItems = [...toMap(items, (item) => item.id).values()];
	const externalIds = uniqueProviderItems.map((item) => item.id);

	const entityMap = new Map<string, { name: string; stableKey: string }>();
	for (const item of uniqueProviderItems) {
		const name = item.name.trim();
		if (!name) continue;

		if (!entityMap.has(name)) {
			const stableKey = createLocalStableKey({ namespace: entityType, value: name });
			entityMap.set(name, { name, stableKey });
		}
	}

	const entityItems = [...entityMap.values()];
	if (entityItems.length === 0) return;

	// Both upserts return the persisted rows (inserted or conflict-updated), so
	// neither needs a follow-up re-select. RETURNING order is not guaranteed,
	// so entities are matched by name below, never by position.

	const entities = await insertEntities(entityItems);
	const providers = await providersRepository.upsertByStableKey(
		externalIds.map((externalId) => ({
			stableKey: createProviderStableKey({ providerName, entityType, externalId }),
			name: providerName,
			entityType,
			externalId,
		})),
		tx,
	);

	const entityIds = toMap(
		entities,
		(entity) => entity.name,
		(entity) => entity.id,
	);
	const providerIds = toMap(
		providers,
		(provider) => provider.externalId,
		(provider) => provider.id,
	);

	const seenAssociations = new Set<string>();
	const associations: Array<ProviderEntityAssociation<T>> = [];
	for (const input of items) {
		const name = input.name.trim();
		if (!name) continue;

		const entityId = entityIds.get(name);
		if (!entityId) continue;

		const providerId = providerIds.get(input.id);
		const key = `${entityId}:${providerId ?? ""}`;
		if (!seenAssociations.has(key)) {
			seenAssociations.add(key);
			associations.push({ input, entityId, providerId });
		}
	}

	await persistAssociations(associations);
}

/** Non-null text column, so the upsert's RETURNING rows type as `EntityRow`. */
type NamedEntityTextColumn = AnySQLiteColumn<{ data: string; notNull: true }>;

/**
 * Shared upsert for named provider entities (genres, keywords, companies, collections).
 * Inserts rows with `onConflictDoUpdate` and returns the persisted rows
 * (inserted or conflict-updated) so callers never re-select them. The
 * `setWhere` guard skips the rewrite when the stored `stableKey` already
 * matches the incoming one — the common re-sync case, where the update would
 * only have bumped `updatedAt` — and the fallback select returns the skipped
 * rows RETURNING no longer yields. A stored `stableKey` the incoming key
 * differs from is left in place (only `updatedAt` is touched), matching the
 * previous behaviour for legacy rows.
 */

export async function upsertNamedEntities(
	table: SQLiteTable & { id: NamedEntityTextColumn; name: NamedEntityTextColumn; stableKey: NamedEntityTextColumn },
	items: Array<{ name: string; stableKey: string }>,
	tx?: DatabaseTransaction,
): Promise<EntityRow[]> {
	if (items.length === 0) return [];

	return await mapChunked(items, async (values) => {
		const client = databaseFactory.getClient({ tx });
		const rows = await client
			.insert(table)
			.values(values)
			.onConflictDoUpdate({
				target: table.name,
				set: { updatedAt: new Date() },
				setWhere: ne(table.stableKey, excludedColumn(table.stableKey)),
			})
			.returning({ id: table.id, name: table.name, stableKey: table.stableKey });
		if (rows.length === values.length) return rows;

		const returnedNames = new Set(rows.map((row) => row.name));
		const missingNames = values.filter((value) => !returnedNames.has(value.name)).map((value) => value.name);
		const skipped = await client
			.select({ id: table.id, name: table.name, stableKey: table.stableKey })
			.from(table)
			.where(inArray(table.name, missingNames));

		return [...rows, ...skipped];
	});
}

/**
 * Wraps syncNamedProviderEntities with the standard guard + error-logging
 * pattern used by genres, keywords, and companies repositories.
 */
export async function processNamedEntities<T extends NamedProviderEntity>({
	items,
	providerName,
	entityType,
	entityLabel,
	tx,
	context,
	insertEntities,
	persistAssociations,
}: {
	items: T[] | undefined;
	providerName: string;
	entityType: ProviderEntityType;
	entityLabel: string;
	tx?: DatabaseTransaction | undefined;
	/** Extra fields attached to the guard/error logs (e.g. `metadataId`). */
	context?: Record<string, unknown> | undefined;
} & ProviderEntitySyncHandlers<T>): Promise<void> {
	const logger = createLogger("processNamedEntities");
	if (!items?.length) {
		logger.debug(`No ${entityLabel} to process`, context);

		return;
	}

	try {
		await syncNamedProviderEntities({
			items,
			providerName,
			entityType,
			tx,
			insertEntities,
			persistAssociations,
		});
	} catch (error) {
		logger.error(`Failed to process ${entityLabel}`, error, context);
		throw error;
	}
}
