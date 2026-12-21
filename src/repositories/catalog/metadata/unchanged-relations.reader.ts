import type { ProviderMetadataResult } from "@reelvault/sdk/plugin";
import { and, eq, inArray, ne, sql } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import type { NamedProviderEntity } from "@/repositories/catalog/provider-entity-sync.writer";
import { toMap } from "@/utils/array/array.utils";

/** Relation surfaces a field lock can protect; each entry deletes that relation's rows for one title. */
export type LockedRelation = "cast" | "crew" | "genres" | "keywords" | "companies" | "collections" | "ratings";

/** A lock on `companies` protects the studio alias too. */
export function isRelationLocked(locked: ReadonlySet<string>, relation: LockedRelation): boolean {
	return relation === "companies" ? locked.has("companies") || locked.has("studios") : locked.has(relation);
}

/** One normalized rating row, as the persistence layer's rating mapping produces it (before the metadata id is attached). */
export interface IncomingRatingRow {
	source: string;
	label: string | undefined;
	value: number;
	maxValue: number;
	votes: number;
	url: string | undefined;
}

/**
 * Relations (of the five a metadata refresh syncs) whose stored rows already
 * equal the normalized incoming payload. Compared inside the sync
 * transaction, before any delete, so a match skips both the delete and the
 * reinsert for that relation.
 */
export async function findUnchangedRelations(
	metadataId: string,
	metadata: ProviderMetadataResult,
	ratingRows: readonly IncomingRatingRow[],
	locked: ReadonlySet<string>,
	tx: DatabaseTransaction,
): Promise<Set<LockedRelation>> {
	const unchanged = new Set<LockedRelation>();

	if (!isRelationLocked(locked, "genres") && (await namedRelationUnchanged(tx, metadataId, "genres", metadata.genres))) {
		unchanged.add("genres");
	}
	if (!isRelationLocked(locked, "keywords") && (await namedRelationUnchanged(tx, metadataId, "keywords", metadata.keywords))) {
		unchanged.add("keywords");
	}
	if (!isRelationLocked(locked, "companies") && (await namedRelationUnchanged(tx, metadataId, "companies", metadata.productionCompanies))) {
		unchanged.add("companies");
	}
	if (!isRelationLocked(locked, "collections") && (await collectionsUnchanged(tx, metadataId, metadata.collection))) {
		unchanged.add("collections");
	}
	if (!isRelationLocked(locked, "ratings") && (await ratingsUnchanged(tx, metadataId, ratingRows))) {
		unchanged.add("ratings");
	}

	return unchanged;
}

/** Trimmed entity name → provider external ids, over the incoming items. */
function incomingNamedProviders(items: readonly NamedProviderEntity[] | undefined): Map<string, Set<string>> {
	const byName = new Map<string, Set<string>>();
	for (const item of items ?? []) {
		const name = item.name.trim();
		if (!name) continue;

		const providers = byName.get(name) ?? new Set<string>();
		providers.add(item.id);
		byName.set(name, providers);
	}

	return byName;
}

function namedProvidersFromRows(rows: Array<{ name: string; externalId: string | null }>): Map<string, Set<string>> {
	const byName = new Map<string, Set<string>>();
	for (const row of rows) {
		const providers = byName.get(row.name) ?? new Set<string>();
		if (row.externalId) providers.add(row.externalId);
		byName.set(row.name, providers);
	}

	return byName;
}

async function existingNamedProviders(
	tx: DatabaseTransaction,
	metadataId: string,
	relation: "genres" | "keywords" | "companies",
): Promise<Map<string, Set<string>>> {
	const client = databaseFactory.getClient({ tx });

	if (relation === "genres") {
		const rows = await client
			.select({ name: schema.genres.name, externalId: schema.providers.externalId })
			.from(schema.metadataGenres)
			.innerJoin(schema.genres, eq(schema.metadataGenres.genreId, schema.genres.id))
			.leftJoin(schema.genreProviders, eq(schema.genreProviders.genreId, schema.genres.id))
			.leftJoin(schema.providers, eq(schema.providers.id, schema.genreProviders.providerId))
			.where(eq(schema.metadataGenres.metadataId, metadataId));

		return namedProvidersFromRows(rows);
	}
	if (relation === "keywords") {
		const rows = await client
			.select({ name: schema.keywords.name, externalId: schema.providers.externalId })
			.from(schema.metadataKeywords)
			.innerJoin(schema.keywords, eq(schema.metadataKeywords.keywordId, schema.keywords.id))
			.leftJoin(schema.keywordProviders, eq(schema.keywordProviders.keywordId, schema.keywords.id))
			.leftJoin(schema.providers, eq(schema.providers.id, schema.keywordProviders.providerId))
			.where(eq(schema.metadataKeywords.metadataId, metadataId));

		return namedProvidersFromRows(rows);
	}

	const rows = await client
		.select({ name: schema.companies.name, externalId: schema.providers.externalId })
		.from(schema.metadataCompanies)
		.innerJoin(schema.companies, eq(schema.metadataCompanies.companyId, schema.companies.id))
		.leftJoin(schema.companyProviders, eq(schema.companyProviders.companyId, schema.companies.id))
		.leftJoin(schema.providers, eq(schema.providers.id, schema.companyProviders.providerId))
		.where(eq(schema.metadataCompanies.metadataId, metadataId));

	return namedProvidersFromRows(rows);
}

function sameStringSets(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
	if (left.size !== right.size) return false;
	for (const value of left) {
		if (!right.has(value)) return false;
	}

	return true;
}

function sameNamedProviders(left: Map<string, Set<string>>, right: Map<string, Set<string>>): boolean {
	if (left.size !== right.size) return false;
	for (const [name, providers] of left) {
		const other = right.get(name);
		if (!(other && sameStringSets(providers, other))) return false;
	}

	return true;
}

async function namedRelationUnchanged(
	tx: DatabaseTransaction,
	metadataId: string,
	relation: "genres" | "keywords" | "companies",
	items: readonly NamedProviderEntity[] | undefined,
): Promise<boolean> {
	const existing = await existingNamedProviders(tx, metadataId, relation);

	return sameNamedProviders(incomingNamedProviders(items), existing);
}

async function existingCollectionsByName(
	tx: DatabaseTransaction,
	metadataId: string,
): Promise<Map<string, { sortOrder: number; providers: Set<string> }>> {
	const client = databaseFactory.getClient({ tx });
	const rows = await client
		.select({
			name: schema.collections.name,
			sortOrder: schema.metadataCollections.sortOrder,
			externalId: schema.providers.externalId,
		})
		.from(schema.metadataCollections)
		.innerJoin(schema.collections, eq(schema.metadataCollections.collectionId, schema.collections.id))
		.leftJoin(schema.collectionProviders, eq(schema.collectionProviders.collectionId, schema.collections.id))
		.leftJoin(schema.providers, eq(schema.providers.id, schema.collectionProviders.providerId))
		.where(eq(schema.metadataCollections.metadataId, metadataId));

	const existing = new Map<string, { sortOrder: number; providers: Set<string> }>();
	for (const row of rows) {
		const entry = existing.get(row.name) ?? { sortOrder: row.sortOrder, providers: new Set<string>() };
		entry.sortOrder = row.sortOrder;
		if (row.externalId) entry.providers.add(row.externalId);
		existing.set(row.name, entry);
	}

	return existing;
}

/** The sort order a reinsert would assign: one past the largest stored for the collection by other titles, else 0. */
async function predictedCollectionSortOrders(
	tx: DatabaseTransaction,
	metadataId: string,
	collectionIds: readonly string[],
): Promise<Map<string, number>> {
	const client = databaseFactory.getClient({ tx });
	const maxRows = await client
		.select({
			collectionId: schema.metadataCollections.collectionId,
			maxSortOrder: sql<number>`MAX(${schema.metadataCollections.sortOrder})`.mapWith(Number),
		})
		.from(schema.metadataCollections)
		.where(and(inArray(schema.metadataCollections.collectionId, [...collectionIds]), ne(schema.metadataCollections.metadataId, metadataId)))
		.groupBy(schema.metadataCollections.collectionId);

	return toMap(
		maxRows,
		(row) => row.collectionId,
		(row) => row.maxSortOrder + 1,
	);
}

/**
 * Collections carry an auto-assigned sort order, so equality also needs the
 * value a reinsert would assign now (computed after this title's rows are
 * deleted, hence over other titles' rows only).
 */
async function collectionsUnchanged(
	tx: DatabaseTransaction,
	metadataId: string,
	items: readonly NamedProviderEntity[] | undefined,
): Promise<boolean> {
	const incoming = incomingNamedProviders(items);
	const existing = await existingCollectionsByName(tx, metadataId);

	if (incoming.size !== existing.size) return false;
	for (const name of incoming.keys()) {
		if (!existing.has(name)) return false;
	}
	if (incoming.size === 0) return true;

	const names = [...incoming.keys()];
	const client = databaseFactory.getClient({ tx });
	const collectionRows = await mapChunked(names, (chunk) =>
		client
			.select({ id: schema.collections.id, name: schema.collections.name })
			.from(schema.collections)
			.where(inArray(schema.collections.name, chunk)),
	);
	const idsByName = toMap(
		collectionRows,
		(row) => row.name,
		(row) => row.id,
	);
	const collectionIds: string[] = [];
	for (const name of names) {
		const id = idsByName.get(name);
		if (!id) return false;
		collectionIds.push(id);
	}

	const predictedById = await predictedCollectionSortOrders(tx, metadataId, collectionIds);
	for (const [name, providers] of incoming) {
		const stored = existing.get(name);
		const id = idsByName.get(name);
		if (!(stored && id)) return false;
		if (stored.sortOrder !== (predictedById.get(id) ?? 0)) return false;
		if (!sameStringSets(providers, stored.providers)) return false;
	}

	return true;
}

async function ratingsUnchanged(tx: DatabaseTransaction, metadataId: string, incomingRows: readonly IncomingRatingRow[]): Promise<boolean> {
	const client = databaseFactory.getClient({ tx });
	const existingRows = await client
		.select({
			source: schema.metadataRatings.source,
			label: schema.metadataRatings.label,
			value: schema.metadataRatings.value,
			maxValue: schema.metadataRatings.maxValue,
			votes: schema.metadataRatings.votes,
			url: schema.metadataRatings.url,
		})
		.from(schema.metadataRatings)
		.where(eq(schema.metadataRatings.metadataId, metadataId));

	// The insert is one ON CONFLICT DO NOTHING statement keyed by source, so a
	// repeated source keeps its first row — the comparison dedupes the same way.
	const incomingBySource = new Map<string, IncomingRatingRow>();
	for (const row of incomingRows) {
		if (!incomingBySource.has(row.source)) incomingBySource.set(row.source, row);
	}
	if (incomingBySource.size !== existingRows.length) return false;

	const existingBySource = toMap(existingRows, (row) => row.source);
	for (const [source, incoming] of incomingBySource) {
		const existing = existingBySource.get(source);
		if (!existing) return false;
		if (existing.label !== (incoming.label ?? null)) return false;
		if (existing.value !== incoming.value) return false;
		if (existing.maxValue !== incoming.maxValue) return false;
		if (existing.votes !== incoming.votes) return false;
		if (existing.url !== (incoming.url ?? null)) return false;
	}

	return true;
}
