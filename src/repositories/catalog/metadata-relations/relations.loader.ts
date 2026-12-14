import type { FieldsConfig } from "@reelvault/sdk/common";
import type { schema } from "@/integrations/drizzle-orm/database.schema";
import { preparedListGenres, preparedListImages, preparedListRatings } from "./batched.reader";
import { loadJunctionRows, loadRelationRows, shouldLoadRelation } from "./explicit.reader";
import { preparedDetailRelations, preparedDetailRow } from "./json.reader";
import { applyDetailRelations, emptyRelationData } from "./payload.mapper";
import type { DetailRelationsRow, MetadataRelationData, RelationClient, RelationItem } from "./relations.types";

function sortCastByOrder(data: MetadataRelationData): void {
	data.cast.sort((a, b) => a.sortOrder - b.sortOrder);
}

/** A stored timestamp fills the SDK DTO as an ISO string; explicit projections that dropped the column keep the epoch placeholder the field mask then drops. */
function toIsoTimestamp(value: unknown): string {
	if (value instanceof Date) return value.toISOString();
	if (typeof value === "string") return value;

	return new Date(0).toISOString();
}

function toWireCollection(row: typeof schema.collections.$inferSelect): RelationItem<"collections"> {
	return { ...row, createdAt: toIsoTimestamp(row.createdAt), updatedAt: toIsoTimestamp(row.updatedAt) };
}

function toWireCompany(row: typeof schema.companies.$inferSelect): RelationItem<"companies"> {
	return { ...row, createdAt: toIsoTimestamp(row.createdAt), updatedAt: toIsoTimestamp(row.updatedAt) };
}

function toWireGenre(row: typeof schema.genres.$inferSelect): RelationItem<"genres"> {
	return { ...row, createdAt: toIsoTimestamp(row.createdAt), updatedAt: toIsoTimestamp(row.updatedAt) };
}

function toWireKeyword(row: typeof schema.keywords.$inferSelect): RelationItem<"keywords"> {
	return { ...row, createdAt: toIsoTimestamp(row.createdAt), updatedAt: toIsoTimestamp(row.updatedAt) };
}

function toWireProvider(row: typeof schema.providers.$inferSelect): RelationItem<"providers"> {
	return { ...row, createdAt: toIsoTimestamp(row.createdAt), updatedAt: toIsoTimestamp(row.updatedAt) };
}

function toWirePerson(row: typeof schema.people.$inferSelect): NonNullable<RelationItem<"cast">["data"]> {
	return { ...row, createdAt: toIsoTimestamp(row.createdAt), updatedAt: toIsoTimestamp(row.updatedAt) };
}

function toWireImage(row: typeof schema.images.$inferSelect): NonNullable<RelationItem<"images">["data"]> {
	return { ...row, createdAt: toIsoTimestamp(row.createdAt), updatedAt: toIsoTimestamp(row.updatedAt) };
}

/** Runs `attach` for every row whose metadata has relation data; rows for unknown ids are dropped. */
function forEachRelation<T extends { metadataId: string | number | null }>(
	relationsByMetadataId: Map<string, MetadataRelationData>,
	rows: readonly T[],
	attach: (data: MetadataRelationData, row: T) => void,
): void {
	for (const row of rows) {
		const data = relationsByMetadataId.get(String(row.metadataId));
		if (data) attach(data, row);
	}
}

/** Default detail projection: one prepared statement returns every relation as JSON. */
export function loadMergedDetailRelations(
	relationsByMetadataId: Map<string, MetadataRelationData>,
	client: RelationClient,
	metadataIds: string[],
): void {
	for (const metadataId of metadataIds) {
		relationsByMetadataId.set(metadataId, emptyRelationData());
	}

	const rows: DetailRelationsRow[] = preparedDetailRelations(client).all({ ids: JSON.stringify(metadataIds) });
	for (const row of rows) {
		const data = relationsByMetadataId.get(row.metadataId);
		if (data) applyDetailRelations(data, row);
	}

	for (const data of relationsByMetadataId.values()) sortCastByOrder(data);
}

/**
 * Single-id detail read: root row and every relation come back from one
 * statement (`preparedDetailRow`). Callers that already hold the root row pass
 * their ids to `loadMergedDetailRelations` instead.
 */
export function loadMergedDetailRow(
	client: RelationClient,
	metadataId: string,
): { metadata: typeof schema.metadata.$inferSelect; relationData: MetadataRelationData } | undefined {
	const row = preparedDetailRow(client).get({ id: metadataId });
	if (!row) return undefined;

	const relationData = emptyRelationData();
	applyDetailRelations(relationData, row);
	sortCastByOrder(relationData);

	return { metadata: row.metadata, relationData };
}

/**
 * Default list projection: batched per-relation queries — faster for a page of
 * ids than per-row correlated subqueries. Measured against the merged JSON
 * coroutine variant (the detail read's pattern): 0.03–0.04 ms vs 0.07 ms for
 * 24 ids and 5.2 ms vs 12.5 ms for 5000 ids. Per-row correlated subqueries plus
 * JSON parsing cost ~2x more than the three junction scans, so the list path
 * keeps the three statements.
 */
export function loadBatchedListRelations(
	relationsByMetadataId: Map<string, MetadataRelationData>,
	client: RelationClient,
	metadataIds: string[],
	relations?: ReadonlySet<string>,
): void {
	const ids = JSON.stringify(metadataIds);
	const load = (name: string): boolean => !relations || relations.has(name);
	const genres = load("genres") ? preparedListGenres(client).all({ ids }) : [];
	const images = load("images") ? preparedListImages(client).all({ ids }) : [];
	const ratings = load("rating") ? preparedListRatings(client).all({ ids }) : [];

	for (const metadataId of metadataIds) {
		relationsByMetadataId.set(metadataId, emptyRelationData());
	}

	forEachRelation(relationsByMetadataId, genres, (data, row) => data.genres.push(toWireGenre(row.data)));

	attachImages(relationsByMetadataId, images);
	attachRatings(relationsByMetadataId, ratings);
}

/** The image rows of a metadata, attached to its relation data. */
function attachImages(
	relationsByMetadataId: Map<string, MetadataRelationData>,
	images: Array<{ metadataId: string; imageType: string; data: typeof schema.images.$inferSelect }>,
): void {
	forEachRelation(relationsByMetadataId, images, (data, row) =>
		data.images.push({ imageType: row.imageType, data: toWireImage(row.data) }),
	);
}

/** The rating rows of a metadata, attached to its relation data. */
function attachRatings(
	relationsByMetadataId: Map<string, MetadataRelationData>,
	ratings: Array<{ metadataId: string | number | null; data: MetadataRelationData["rating"]["scores"][number] }>,
): void {
	forEachRelation(relationsByMetadataId, ratings, (data, row) => data.rating.scores.push(row.data));
}

/** Explicit-field projection: per-relation queries with exactly the requested columns. */
export async function loadExplicitRelations<F extends string>(
	relationsByMetadataId: Map<string, MetadataRelationData>,
	client: RelationClient,
	metadataIds: string[],
	options: { fields: FieldsConfig<F> | undefined; isDetailPage: boolean; relations?: ReadonlySet<string> | undefined },
): Promise<void> {
	const { fields, isDetailPage, relations } = options;
	const includes = (rel: string) => shouldLoadRelation(fields, rel, isDetailPage) && (!relations || relations.has(rel));
	// One JSON encoding of the id list for every relation statement below.
	const idsJson = JSON.stringify(metadataIds);

	const [[collections, companies, genres, keywords, providers], [cast, crew, images, ratings, lockedFields]] = await Promise.all([
		loadJunctionRows(client, metadataIds, fields, includes, idsJson),
		loadRelationRows(client, metadataIds, fields, includes, idsJson),
	]);

	for (const metadataId of metadataIds) {
		relationsByMetadataId.set(metadataId, emptyRelationData());
	}

	forEachRelation(relationsByMetadataId, collections, (data, row) => data.collections.push(toWireCollection(row.data)));

	forEachRelation(relationsByMetadataId, companies, (data, row) => data.companies.push(toWireCompany(row.data)));

	forEachRelation(relationsByMetadataId, genres, (data, row) => data.genres.push(toWireGenre(row.data)));

	forEachRelation(relationsByMetadataId, keywords, (data, row) => data.keywords.push(toWireKeyword(row.data)));

	forEachRelation(relationsByMetadataId, cast, (data, row) =>
		data.cast.push({
			role: row.role ?? "",
			character: row.character ?? null,
			sortOrder: row.sortOrder ?? -1,
			data: toWirePerson(row.data),
		}),
	);

	forEachRelation(relationsByMetadataId, crew, (data, row) =>
		data.crew.push({
			job: row.job ?? "",
			department: row.department ?? "",
			data: toWirePerson(row.data),
		}),
	);

	attachImages(relationsByMetadataId, images);
	attachRatings(relationsByMetadataId, ratings);

	forEachRelation(relationsByMetadataId, providers, (data, row) => data.providers.push(toWireProvider(row.data)));

	forEachRelation(relationsByMetadataId, lockedFields, (data, row) => data.lockedFields.push(row.field));

	for (const data of relationsByMetadataId.values()) sortCastByOrder(data);
}
