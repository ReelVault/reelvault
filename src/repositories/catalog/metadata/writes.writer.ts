import type { CreateMetadata, FieldsQuery } from "@reelvault/sdk/common";
import type { ProviderMetadataResult } from "@reelvault/sdk/plugin";
import { and, eq, type SQL, sql } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { parseStandardQuery } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { runInTransaction } from "@/integrations/drizzle-orm/query/transaction.utils";
import { toMetadataValues } from "@/integrations/drizzle-orm/utils/metadata-values.mapper";
import { createLocalMetadataStableKey, createProviderStableKey } from "@/integrations/drizzle-orm/utils/stable-key.utils";
import type { LocalMetadataCard } from "@/repositories/catalog/metadata-relations/relations.types";
import { providersRepository } from "@/repositories/catalog/providers.repository";
import { hasEntry } from "@/utils/array/array.utils";
import { DomainError } from "@/utils/errors/domain.errors";

import { applyMetadataStatsChange, applyMissingTranslationDelta, readMetadataStatsRow } from "./metadata-stats.repository";
import { findMetadataProvider, metadataProviders, metadataTable, normalizeProviderLinks } from "./metadata-tables.utils";
import { findById, getLockedFields } from "./queries.reader";
import { changedRefreshColumns, type MetadataRefreshValues, type StoredRefreshValues } from "./refresh-values.utils";
import { refreshSortKeys } from "./sort-key.writer";

/** The scalar values a metadata row is written with. */
type MetadataInsertValues = Parameters<typeof metadataTable.findOrCreate>[0]["values"];

/** `contentRating` is a host/plugin field with no SDK create/update contract yet. */
type MetadataUpdateValues = (CreateMetadata | Partial<CreateMetadata>) & {
	contentRating?: string | null | undefined;
};

/**
 * A season/episode sync reported fallback-language content for this title —
 * raise the series-level flag so the admin missing-translation filter finds
 * it. Deliberately never clears the flag: child syncs see partial data, only
 * a full metadata refresh (own metadata + all seasons) may clear it. The
 * conditional update flips only an unflagged row, so the counter moves
 * exactly when a row comes back.
 */
export async function flagMissingTranslation(metadataId: string, tx?: DatabaseTransaction): Promise<void> {
	const write = async (): Promise<void> => {
		const client = databaseFactory.getClient({ tx });
		const [flagged] = await client
			.update(schema.metadata)
			.set({ hasMissingTranslation: true, updatedAt: new Date() })
			.where(and(eq(schema.metadata.id, metadataId), sql`${schema.metadata.hasMissingTranslation} IS NOT 1`))
			.returning({ id: schema.metadata.id });
		if (flagged) await applyMissingTranslationDelta(tx);
	};

	// Inside a caller's transaction the write already holds the lock; standalone
	// callers queue on it instead of busy-waiting on an open transaction.
	if (tx) {
		await write();

		return;
	}

	await databaseFactory.runWrite(write);
}

export async function setLockedFields(metadataId: string, fields: readonly string[], tx?: DatabaseTransaction): Promise<void> {
	await runInTransaction(tx, async (transaction) => {
		const client = databaseFactory.getClient({ tx: transaction });
		await client.delete(schema.metadataLockedFields).where(eq(schema.metadataLockedFields.metadataId, metadataId));
		if (fields.length > 0) {
			const uniqueFields: string[] = [];
			const seen = new Set<string>();
			for (const f of fields) {
				const trimmed = f.trim();
				if (trimmed.length === 0 || seen.has(trimmed)) continue;

				seen.add(trimmed);
				uniqueFields.push(trimmed);
			}

			if (uniqueFields.length > 0) {
				await client.insert(schema.metadataLockedFields).values(
					uniqueFields.map((field) => ({
						metadataId,
						field,
					})),
				);
			}
		}
	});
}

export async function createAndRead<F extends string>(
	body: CreateMetadata,
	query?: FieldsQuery<F>,
): Promise<LocalMetadataCard<F> | undefined> {
	const { fields } = parseStandardQuery(query);
	const { lockedFields, ...metadataValues } = body;
	const metadata = await databaseFactory.transaction(async (tx) => {
		const created = await findOrCreateByIdentity({
			title: metadataValues.title,
			type: metadataValues.type,
			releaseDate: metadataValues.releaseDate,
			values: metadataValues,
			tx,
		});
		if (created && lockedFields && lockedFields.length > 0) {
			await setLockedFields(created.id, lockedFields, tx);
		}

		return created;
	});

	if (!metadata) return undefined;

	return await findById({ primaryId: metadata.id, fields });
}

export async function updateAndRead<F extends string>(
	metadataId: string,
	values: MetadataUpdateValues,
	query?: FieldsQuery<F>,
): Promise<LocalMetadataCard<F> | undefined> {
	const { fields } = parseStandardQuery(query);
	const { lockedFields, ...metadataValues } = values;

	await databaseFactory.transaction(async (tx) => {
		if (hasEntry(metadataValues)) {
			const before = await readMetadataStatsRow(metadataId, tx);
			const [after] = await databaseFactory
				.getClient({ tx })
				.update(schema.metadata)
				.set({ updatedAt: new Date(), ...metadataValues })
				.where(eq(schema.metadata.id, metadataId))
				.returning({
					type: schema.metadata.type,
					matchScore: schema.metadata.matchScore,
					hasMissingTranslation: schema.metadata.hasMissingTranslation,
				});
			await applyMetadataStatsChange(before, after, tx);
			if ("title" in metadataValues || "sortTitle" in metadataValues) await refreshSortKeys([metadataId], tx);
		}

		if (lockedFields !== undefined) {
			await setLockedFields(metadataId, lockedFields, tx);
		}
	});

	return await findById({ primaryId: metadataId, fields });
}

/**
 * Writes the provider values of a refresh that differ from the stored row and
 * names only those columns in the update, so a refresh that finds nothing new
 * (the common case) costs one read. Returns whether a row was rewritten.
 *
 * `storedSnapshot` is the row as loaded when the refresh started. When the
 * provider values match it, nothing is written and no transaction is opened.
 * Race: an admin edit made after that load is preserved in that case — the
 * refresh had nothing to write when it loaded the row, so it does not clobber
 * the edit. When the values differ from the snapshot, the transaction below
 * re-reads the current row and recomputes the diff against it, so a changed
 * refresh writes and reports stats exactly as without a snapshot.
 */
export async function updateChangedValues(
	metadataId: string,
	values: MetadataRefreshValues,
	storedSnapshot?: StoredRefreshValues,
): Promise<boolean> {
	if (storedSnapshot && !hasEntry(changedRefreshColumns(storedSnapshot, values))) return false;

	return await databaseFactory.transaction(async (tx) => {
		const client = databaseFactory.getClient({ tx });
		const [stored] = await client
			.select({
				title: schema.metadata.title,
				originalTitle: schema.metadata.originalTitle,
				overview: schema.metadata.overview,
				tagline: schema.metadata.tagline,
				releaseDate: schema.metadata.releaseDate,
				status: schema.metadata.status,
				budget: schema.metadata.budget,
				revenue: schema.metadata.revenue,
				popularity: schema.metadata.popularity,
				hasMissingTranslation: schema.metadata.hasMissingTranslation,
				type: schema.metadata.type,
				matchScore: schema.metadata.matchScore,
			})
			.from(schema.metadata)
			.where(eq(schema.metadata.id, metadataId))
			.limit(1);
		if (!stored) return false;

		const changed = changedRefreshColumns(stored, values);
		if (!hasEntry(changed)) return false;

		const [after] = await client
			.update(schema.metadata)
			.set({ updatedAt: new Date(), ...changed })
			.where(eq(schema.metadata.id, metadataId))
			.returning({
				type: schema.metadata.type,
				matchScore: schema.metadata.matchScore,
				hasMissingTranslation: schema.metadata.hasMissingTranslation,
			});
		await applyMetadataStatsChange(
			{ type: stored.type, matchScore: stored.matchScore, hasMissingTranslation: stored.hasMissingTranslation },
			after,
			tx,
		);
		if (changed.title !== undefined) await refreshSortKeys([metadataId], tx);

		return true;
	});
}

/** The title, type and release date that identify a metadata row (the unique index columns). */
function identityWhere({ title, type, releaseDate }: Pick<CreateMetadata, "title" | "type" | "releaseDate">): SQL | undefined {
	return and(eq(schema.metadata.title, title), eq(schema.metadata.type, type), eq(schema.metadata.releaseDate, releaseDate));
}

export async function findOrCreateByIdentity({
	title,
	type,
	releaseDate,
	values,
	tx,
}: {
	title: CreateMetadata["title"];
	type: CreateMetadata["type"];
	releaseDate: CreateMetadata["releaseDate"];
	values: CreateMetadata;
	tx?: DatabaseTransaction | undefined;
}) {
	const stableKey = createLocalMetadataStableKey({ title, type, releaseDate });
	const where = identityWhere({ title, type, releaseDate });
	let before: Awaited<ReturnType<typeof metadataTable.selectFirst>> | undefined;
	if (where) before = await metadataTable.selectFirst({ where, tx });

	const created = await metadataTable.findOrCreate({
		where,
		values: { ...values, stableKey },
		tx,
	});
	if (created) {
		await refreshSortKeys([created.id], tx);
		await applyMetadataStatsChange(before, created, tx);

		return created;
	}

	// The insert lost to the unique index on a case/Unicode variant of the same
	// identity (the fallback WHERE compared the raw values). The stable key is
	// the row identity, so re-read by it.
	return await metadataTable.selectFirst({ where: eq(schema.metadata.stableKey, stableKey), tx });
}

/** Applies the unlocked scalar values to an existing metadata row, or creates the row. */
async function upsertMetadataRow(
	metadata: typeof schema.metadata.$inferSelect | undefined,
	metadataValues: MetadataInsertValues,
	metadataWhere: SQL | undefined,
	tx: DatabaseTransaction | undefined,
): Promise<typeof schema.metadata.$inferSelect | undefined> {
	if (!metadata) {
		const before = await metadataTable.selectFirst({ where: metadataWhere, tx });
		const created = await metadataTable.findOrCreate({ where: metadataWhere, values: metadataValues, tx });
		if (created) await refreshSortKeys([created.id], tx);
		await applyMetadataStatsChange(before, created, tx);

		return created;
	}

	// Never clobber scalar fields the user explicitly locked.
	const locked = new Set(await getLockedFields(metadata.id, tx));
	const updateValues: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(metadataValues)) {
		if (!locked.has(key)) updateValues[key] = value;
	}

	if (!hasEntry(updateValues)) return metadata;

	const [updated] = await databaseFactory
		.getClient({ tx })
		.update(schema.metadata)
		.set(updateValues)
		.where(eq(schema.metadata.id, metadata.id))
		.returning();

	if (updated) {
		await applyMetadataStatsChange(metadata, updated, tx);
		if ("title" in updateValues || "sortTitle" in updateValues) await refreshSortKeys([updated.id], tx);
	}

	return updated ?? metadata;
}

export async function findOrCreateMetadata({
	type,
	providerName,
	providers,
	results,
	matchScore,
	tx,
	mergeConflict,
}: {
	type: "movie" | "tv_show";
	providerName: string;
	providers?: ReadonlyArray<{ name: string; externalId: string }> | undefined;
	results: ProviderMetadataResult;
	matchScore?: number | undefined;
	tx?: DatabaseTransaction | undefined;
	/** Folds a raw-identity duplicate into the provider-linked row (the caller owns the merge repository). */
	mergeConflict?: ((targetId: string, sourceId: string) => Promise<void>) | undefined;
}) {
	const links = normalizeProviderLinks(providerName, results.externalId, providers);

	const existingLink = await findMetadataProvider({ externalId: results.externalId, name: providerName, entityType: type, tx });
	if (existingLink?.metadata) {
		await linkProviders(existingLink.metadata.id, type, links, tx);

		return { metadata: existingLink.metadata, created: false, linkedProviders: [] };
	}

	const stableKey = createProviderStableKey({ providerName, entityType: type, externalId: results.externalId });

	const metadataWhere = identityWhere({ title: results.title, type, releaseDate: results.releaseDate });
	const existingByStableKey = await metadataTable.selectFirst({ where: eq(schema.metadata.stableKey, stableKey), tx });
	const candidateByIdentity = await metadataTable.selectFirst({ where: metadataWhere, tx });
	if (existingByStableKey && candidateByIdentity && candidateByIdentity.id !== existingByStableKey.id && mergeConflict) {
		// The update below would collide with this duplicate's unique identity
		// (title, type, release_date); fold it into the provider-linked row first.
		await mergeConflict(existingByStableKey.id, candidateByIdentity.id);
	}

	const existingMetadata = existingByStableKey ? null : candidateByIdentity;
	const created = !(existingByStableKey ?? existingMetadata);
	const metadataValues = {
		stableKey,
		type,
		...toMetadataValues(results, providerName, matchScore),
	};
	let metadata = existingByStableKey ?? existingMetadata ?? undefined;
	metadata = await upsertMetadataRow(metadata, metadataValues, metadataWhere, tx);

	if (!metadata) throw new DomainError("internal", "Error while creating metadata", { code: "metadata.create_failed" });

	const metadataWithStableKey = metadata.stableKey ? metadata : { ...metadata, stableKey };
	const patch: { stableKey?: string; primaryProviderId?: string } = {};
	if (!metadata.stableKey) patch.stableKey = stableKey;

	if (!metadata.primaryProviderId) patch.primaryProviderId = providerName;

	if (hasEntry(patch)) {
		await metadataTable.update({ primaryId: metadata.id, values: patch, tx });
	}

	await linkProviders(metadata.id, type, links, tx);

	// Reported, not logged here: this runs inside the caller's write transaction,
	// and a log record would extend the BEGIN IMMEDIATE lock hold.
	return { metadata: metadataWithStableKey, created, linkedProviders: links.map((link) => link.name) };
}

export async function linkProviders(
	metadataId: string,
	type: "movie" | "tv_show",
	links: ReadonlyArray<{ name: string; externalId: string }>,
	tx?: DatabaseTransaction,
): Promise<void> {
	if (links.length === 0) return;

	const providers = await providersRepository.upsertByStableKey(
		links.map((link) => ({
			stableKey: createProviderStableKey({ providerName: link.name, entityType: type, externalId: link.externalId }),
			name: link.name,
			entityType: type,
			externalId: link.externalId,
		})),
		tx,
	);

	if (providers.length > 0) {
		await metadataProviders.insert({
			values: providers.map((provider) => ({ metadataId, providerId: provider.id })),
			tx,
		});
	}
}
