import { type FieldsConfig, isMetadataImageKind, type MetadataImageKind } from "@reelvault/sdk/common";
import { and, eq, inArray, type SQL } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { idListSubquery } from "@/integrations/drizzle-orm/query/id-list.utils";
import { includesField } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { createPreparedQuery } from "@/integrations/drizzle-orm/query/prepared-queries.utils";
import { fieldsSegment } from "@/integrations/drizzle-orm/query/table-access/field-projection.utils";
import { metadataImageOn } from "@/integrations/drizzle-orm/utils/join-conditions.utils";
import { loadNamedRelation } from "@/integrations/drizzle-orm/utils/named-relation.reader";
import { MemoryCache } from "@/utils/cache/memory.cache";

import { castColumns, crewColumns, imageColumns, personColumns, ratingColumns, selectColumns } from "./columns.constants";
import { NAMED_RELATIONS, type NamedRelationName } from "./named-relations.constants";
import type { MetadataRelationData, RelationClient } from "./relations.types";

/**
 * Explicit projections are a pure function of `fields`, so each distinct
 * column set is one fixed SQL shape: the id list travels as a single JSON
 * parameter through `json_each` (the batched/default readers' pattern) and
 * the statement is prepared once per connection instead of being rebuilt —
 * with a fresh `IN (...)` text per page size — on every page. The cache is
 * bounded LRU by signature; evicting an entry drops its per-client prepared
 * statements with it, and a miss simply prepares the shape again.
 */
const EXPLICIT_PREPARED_CACHE_MAX_ENTRIES = 256;

interface PreparedIdsQuery {
	execute(params: { ids: string }): Promise<unknown[]>;
}

type PreparedIdsGetter = (client: RelationClient) => PreparedIdsQuery;

const preparedExplicitQueries = new MemoryCache<PreparedIdsGetter>({
	ttlMs: -1,
	maxSize: EXPLICIT_PREPARED_CACHE_MAX_ENTRIES,
	name: "explicit-metadata-relation-prepared",
});

function preparedExplicit(signature: string, build: (client: RelationClient) => PreparedIdsQuery): PreparedIdsGetter {
	const cached = preparedExplicitQueries.get(signature);
	if (cached) return cached;

	const getter = createPreparedQuery(build);
	preparedExplicitQueries.set(signature, getter);

	return getter;
}

async function loadPrepared(
	signature: string,
	build: (client: RelationClient) => PreparedIdsQuery,
	client: RelationClient,
	idsJson: string,
): Promise<unknown[]> {
	// An empty id list stringifies to "[]"; no statement runs for it.
	if (idsJson === "[]") return [];

	return await preparedExplicit(signature, build)(client).execute({ ids: idsJson });
}

/**
 * Selection objects are stable — a full column set or a `pickColumnsCached`
 * result — and are never mutated, so each one's sorted key list is computed
 * once (the same WeakMap pattern as `pickColumnsCached`).
 */
const columnsSignatureCache = new WeakMap<Record<string, unknown>, string>();

function columnsSignature(selection: Record<string, unknown>): string {
	const cached = columnsSignatureCache.get(selection);
	if (cached !== undefined) return cached;

	const signature = Object.keys(selection).toSorted().join(",");
	columnsSignatureCache.set(selection, signature);

	return signature;
}

interface JunctionRow<TData> {
	metadataId: string;
	data: TData;
}

type ExplicitJunctionRows = [
	Array<JunctionRow<typeof schema.collections.$inferSelect>>,
	Array<JunctionRow<typeof schema.companies.$inferSelect>>,
	Array<JunctionRow<typeof schema.genres.$inferSelect>>,
	Array<JunctionRow<typeof schema.keywords.$inferSelect>>,
	Array<JunctionRow<typeof schema.providers.$inferSelect>>,
];

/** Plain junction relations (metadata↔entity lists) for explicit field projections. */
export function loadJunctionRows<F extends string>(
	client: RelationClient,
	metadataIds: string[],
	fields: FieldsConfig<F> | undefined,
	includes: (rel: string) => boolean,
	idsJson?: string,
): Promise<ExplicitJunctionRows>;
export async function loadJunctionRows<F extends string>(
	client: RelationClient,
	metadataIds: string[],
	fields: FieldsConfig<F> | undefined,
	includes: (rel: string) => boolean,
	idsJson: string = JSON.stringify(metadataIds),
): Promise<unknown> {
	const load = (name: NamedRelationName) => loadIf(includes(name), async () => await loadJunction(name, client, idsJson, fields));

	return await Promise.all([load("collections"), load("companies"), load("genres"), load("keywords"), load("providers")]);
}

async function loadJunction<F extends string>(
	name: NamedRelationName,
	client: RelationClient,
	idsJson: string,
	fields: FieldsConfig<F> | undefined,
): Promise<unknown[]> {
	const data = selectColumns(relationFields(fields, name), NAMED_RELATIONS[name].columns);
	const signature = `junction:${name}:${columnsSignature(data)}`;

	return await loadPrepared(
		signature,
		(placeClient) => loadNamedRelation(placeClient, idListSubquery, { ...namedRelationBindings(name), data }).prepare(),
		client,
		idsJson,
	);
}

/** The four junction bindings of one named relation, without its projection. */
function namedRelationBindings(name: NamedRelationName) {
	const relation = NAMED_RELATIONS[name];

	return {
		metadataId: relation.metadataId,
		junctionTable: relation.junctionTable,
		entityColumn: relation.entityColumn,
		entityTable: relation.entityTable,
	};
}

interface PersonCreditRow {
	metadataId: string;
	data: typeof schema.people.$inferSelect;
}

interface CastRow extends PersonCreditRow {
	role?: string;
	character?: string | null;
	sortOrder?: number;
}

interface CrewRow extends PersonCreditRow {
	job?: string;
	department?: string;
}

interface ImageRow {
	metadataId: string;
	imageType: typeof schema.metadataImages.$inferSelect.imageType;
	data: typeof schema.images.$inferSelect;
}

interface RatingRow {
	metadataId: string;
	// The junction table's `$inferSelect` widens `metadataId` through its
	// generic column map; the stored column is `notNull`, which is the
	// score shape the loader attaches.
	data: MetadataRelationData["rating"]["scores"][number];
}

interface LockedFieldRow {
	metadataId: string;
	field: string;
}

type ExplicitRelationRows = [CastRow[], CrewRow[], ImageRow[], RatingRow[], LockedFieldRow[]];

/** Person, media and rating relations for explicit field projections. */
export function loadRelationRows<F extends string>(
	client: RelationClient,
	metadataIds: string[],
	fields: FieldsConfig<F> | undefined,
	includes: (rel: string) => boolean,
	idsJson?: string,
): Promise<ExplicitRelationRows>;
export async function loadRelationRows<F extends string>(
	client: RelationClient,
	metadataIds: string[],
	fields: FieldsConfig<F> | undefined,
	includes: (rel: string) => boolean,
	idsJson: string = JSON.stringify(metadataIds),
): Promise<unknown> {
	return await Promise.all([
		loadIf(includes("cast"), async () => await loadCast(client, idsJson, fields)),
		loadIf(includes("crew"), async () => await loadCrew(client, idsJson, fields)),
		loadIf(includes("images"), async () => await loadImages(client, idsJson, fields)),
		loadIf(includes("rating"), async () => await loadRatings(client, idsJson, fields)),
		loadIf(includes("lockedFields"), async () => await loadLockedFields(client, idsJson)),
	]);
}

/** The image kinds a projection keeps, sorted so equal sets share one prepared statement; undefined keeps every kind. */
function narrowedImageTypes(fields: FieldsConfig | undefined): MetadataImageKind[] | undefined {
	return fields?.imageTypes ? fields.imageTypes.filter((kind) => isMetadataImageKind(kind)).toSorted() : undefined;
}

function imageTypeCondition(imageTypes: MetadataImageKind[] | undefined): SQL | undefined {
	return imageTypes ? inArray(schema.metadataImages.imageType, imageTypes) : undefined;
}

async function loadCast<F extends string>(
	client: RelationClient,
	idsJson: string,
	fields: FieldsConfig<F> | undefined,
): Promise<unknown[]> {
	const credit = selectColumns(relationFields(fields, "cast"), castColumns);
	const data = selectColumns(nestedRelationFields(relationFields(fields, "cast"), "data"), personColumns);
	const signature = `cast:${columnsSignature(credit)}:${columnsSignature(data)}`;

	return await loadPrepared(
		signature,
		(placeClient) =>
			placeClient
				.select({ metadataId: schema.metadataCast.metadataId, ...credit, data })
				.from(schema.metadataCast)
				.innerJoin(schema.people, eq(schema.people.id, schema.metadataCast.personId))
				.where(inArray(schema.metadataCast.metadataId, idListSubquery))
				.prepare(),
		client,
		idsJson,
	);
}

async function loadCrew<F extends string>(
	client: RelationClient,
	idsJson: string,
	fields: FieldsConfig<F> | undefined,
): Promise<unknown[]> {
	const credit = selectColumns(relationFields(fields, "crew"), crewColumns);
	const data = selectColumns(nestedRelationFields(relationFields(fields, "crew"), "data"), personColumns);
	const signature = `crew:${columnsSignature(credit)}:${columnsSignature(data)}`;

	return await loadPrepared(
		signature,
		(placeClient) =>
			placeClient
				.select({ metadataId: schema.metadataCrew.metadataId, ...credit, data })
				.from(schema.metadataCrew)
				.innerJoin(schema.people, eq(schema.people.id, schema.metadataCrew.personId))
				.where(inArray(schema.metadataCrew.metadataId, idListSubquery))
				.prepare(),
		client,
		idsJson,
	);
}

async function loadImages<F extends string>(
	client: RelationClient,
	idsJson: string,
	fields: FieldsConfig<F> | undefined,
): Promise<unknown[]> {
	const data = selectColumns(nestedRelationFields(relationFields(fields, "images"), "data"), imageColumns);
	// The kinds are a closed set, so each combination is one prepared statement shape.
	const imageTypes = narrowedImageTypes(fields);
	const signature = `images:${columnsSignature(data)}:${imageTypes?.join("|") ?? "all"}`;

	return await loadPrepared(
		signature,
		(placeClient) =>
			placeClient
				.select({ metadataId: schema.metadataImages.metadataId, imageType: schema.metadataImages.imageType, data })
				.from(schema.metadataImages)
				.innerJoin(schema.images, metadataImageOn)
				.where(and(inArray(schema.metadataImages.metadataId, idListSubquery), imageTypeCondition(imageTypes)))
				.prepare(),
		client,
		idsJson,
	);
}

async function loadRatings<F extends string>(
	client: RelationClient,
	idsJson: string,
	fields: FieldsConfig<F> | undefined,
): Promise<unknown[]> {
	const data = selectColumns(ratingFields(fields), ratingColumns);
	const signature = `rating:${columnsSignature(data)}`;

	return await loadPrepared(
		signature,
		(placeClient) =>
			placeClient
				.select({ metadataId: schema.metadataRatings.metadataId, data })
				.from(schema.metadataRatings)
				.where(inArray(schema.metadataRatings.metadataId, idListSubquery))
				.prepare(),
		client,
		idsJson,
	);
}

async function loadLockedFields(client: RelationClient, idsJson: string): Promise<unknown[]> {
	return await loadPrepared(
		"lockedFields",
		(placeClient) =>
			placeClient
				.select({ metadataId: schema.metadataLockedFields.metadataId, field: schema.metadataLockedFields.field })
				.from(schema.metadataLockedFields)
				.where(inArray(schema.metadataLockedFields.metadataId, idListSubquery))
				.prepare(),
		client,
		idsJson,
	);
}

/**
 * Per-segment memo of each relation's requested subfields, keyed by the
 * sorted-unique segment of the fields array (`fieldsSegment`, computed once
 * per array and shared with the projection cache). Cursor/offset pages and
 * required-field augmentation mint a fresh array per request, so an
 * array-identity key missed on every derived config and paid a filter+map
 * scan per relation; the segment is a pure function of the array contents,
 * so reordered, duplicated and derived spellings of one projection share
 * one entry and one set instance. The bound evicts the oldest segment; a
 * miss simply recomputes. The memoized sets are only read downstream
 * (`selectColumns`, `nestedRelationFields`).
 */
const RELATION_FIELDS_CACHE_MAX_ENTRIES = 256;

const relationFieldsBySegment = new Map<string, Map<string, Set<string> | undefined>>();

function relationFields<F extends string>(fields: FieldsConfig<F> | undefined, relation: string): Set<string> | undefined {
	if (!fields?.fields.length) return undefined;

	const segment = fieldsSegment(fields.fields);
	let byRelation = relationFieldsBySegment.get(segment);
	if (!byRelation) {
		if (relationFieldsBySegment.size >= RELATION_FIELDS_CACHE_MAX_ENTRIES) {
			const oldest = relationFieldsBySegment.keys().next().value;
			if (oldest !== undefined) relationFieldsBySegment.delete(oldest);
		}
		byRelation = new Map();
		relationFieldsBySegment.set(segment, byRelation);
	}
	if (byRelation.has(relation)) return byRelation.get(relation);

	let requested: Set<string> | undefined;
	if (includesField(fields, relation)) {
		requested = undefined;
	} else {
		requested = new Set(fields.fields.filter((field) => field.startsWith(`${relation}.`)).map((field) => field.slice(relation.length + 1)));
	}
	byRelation.set(relation, requested);

	return requested;
}

function nestedRelationFields(fields: Set<string> | undefined, relation: string): Set<string> | undefined {
	if (!fields || fields.has(relation)) return undefined;

	const prefix = `${relation}.`;
	const result = new Set<string>();
	for (const field of fields) {
		if (field.startsWith(prefix)) result.add(field.slice(relation.length + 1));
	}

	return result;
}

function ratingFields<F extends string>(fields: FieldsConfig<F> | undefined): Set<string> | undefined {
	return nestedRelationFields(relationFields(fields, "rating"), "scores");
}

export function shouldLoadRelation<F extends string>(
	fields: FieldsConfig<F> | undefined,
	relation: string,
	isDetailPage: boolean,
): boolean {
	if (fields?.fields.length) {
		return includesField(fields, relation);
	}

	if (isDetailPage) return true;

	return relation === "images" || relation === "genres" || relation === "rating";
}

async function loadIf<T>(condition: boolean, load: () => T[] | Promise<T[]>): Promise<T[]> {
	if (!condition) return [];

	return await load();
}
