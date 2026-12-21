import type { ProviderEntityType } from "@reelvault/sdk/common";
import { and, eq, inArray, ne, or } from "drizzle-orm";

import type { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { excludedColumn } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { defineRepository, defineTableAccess } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import { createProviderStableKey } from "@/integrations/drizzle-orm/utils/stable-key.utils";

const providers = defineTableAccess("providers", {
	primaryKeyColumn: "id",
});

const overrides = {
	async upsertByStableKey(
		values: Array<{ stableKey: string; name: string; entityType: ProviderEntityType; externalId: string }>,
		tx?: DatabaseTransaction,
	): Promise<Array<typeof schema.providers.$inferSelect>> {
		if (values.length === 0) return [];

		// Chunk the multi-row upsert — an unbounded cast/crew list can exceed
		// SQLite's bound-variable limit and holds the write lock longer. The
		// setWhere guard skips the rewrite (heap, indexes and WAL) when the
		// stored row already carries the incoming values — the common re-sync
		// case, since the same provider rows recur once per title — and the
		// fallback select returns the skipped rows RETURNING no longer yields.
		return await mapChunked(values, async (chunkValues) => {
			const rows = await providers.upsert({
				values: chunkValues,
				target: providers.table.stableKey,
				set: {
					name: excludedColumn(providers.table.name),
					entityType: excludedColumn(providers.table.entityType),
					externalId: excludedColumn(providers.table.externalId),
					updatedAt: new Date(),
				},
				setWhere: or(
					ne(providers.table.name, excludedColumn(providers.table.name)),
					ne(providers.table.entityType, excludedColumn(providers.table.entityType)),
					ne(providers.table.externalId, excludedColumn(providers.table.externalId)),
				),
				returning: true,
				tx,
			});
			if (rows.length === chunkValues.length) return rows;

			const returnedKeys = new Set(rows.map((row) => row.stableKey));
			const missingKeys = chunkValues.filter((value) => !returnedKeys.has(value.stableKey)).map((value) => value.stableKey);
			const skipped = await providers.selectMany({ where: inArray(providers.table.stableKey, missingKeys), tx });

			return [...rows, ...skipped];
		});
	},

	async findOrCreateByIdentity({
		name,
		entityType,
		externalId,
		tx,
	}: {
		name: string;
		entityType: ProviderEntityType;
		externalId: string;
		tx?: DatabaseTransaction | undefined;
	}) {
		const stableKey = createProviderStableKey({ providerName: name, entityType, externalId });

		return await getProvidersRepository().findOrCreate({
			where: and(eq(providers.table.name, name), eq(providers.table.entityType, entityType), eq(providers.table.externalId, externalId)),
			values: {
				stableKey,
				name,
				entityType,
				externalId,
			},
			tx,
		});
	},
};

export const providersRepository = defineRepository(providers, overrides);

/** Methods dispatch through the singleton: the lint rule forbids referencing the const before its definition. */
function getProvidersRepository() {
	return providersRepository;
}
