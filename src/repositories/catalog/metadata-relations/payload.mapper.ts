import {
	isRelationItem,
	parseJsonRelationArray,
	parseJsonRelationArrayWith,
	reviveJsonItem,
} from "@/integrations/drizzle-orm/utils/relation-json.utils";
import { safeParseJson } from "@/utils/text/json.utils";
import { isRecord } from "@/utils/types/type.utils";

import {
	castDateKeys,
	castKeys,
	collectionDateKeys,
	collectionKeys,
	companyDateKeys,
	companyKeys,
	crewDateKeys,
	crewKeys,
	genreDateKeys,
	genreKeys,
	imageDateKeys,
	imageKeys,
	imagePayloadKeys,
	keywordDateKeys,
	keywordKeys,
	personDateKeys,
	personKeys,
	providerDateKeys,
	providerKeys,
	ratingDateKeys,
	ratingKeys,
} from "./columns.constants";
import type { DetailRelationsRow, MetadataRelationData, RelationItem } from "./relations.types";

/** Fresh empty relation payload — callers mutate the arrays, so never share one instance. */
export function emptyRelationData(): MetadataRelationData {
	return {
		collections: [],
		companies: [],
		genres: [],
		keywords: [],
		cast: [],
		crew: [],
		images: [],
		rating: { avgScore: 0, scores: [] },
		providers: [],
		lockedFields: [],
	};
}

/** The JSON revival turns timestamps back into `Date` objects; the SDK DTO carries ISO strings, so they serialize again here. */
function serializeRevivedDates(item: object, dateKeys: readonly string[]): void {
	for (const key of dateKeys) {
		const value: unknown = Reflect.get(item, key);
		if (value instanceof Date) Reflect.set(item, key, value.toISOString());
	}
}

/** Relation payloads arrive as JSON strings; the SQL builder fixes the shape. */
function parsePayload<T extends object>(payload: string, keys: readonly string[], dateKeys: readonly string[]): T[] {
	const items: T[] = parseJsonRelationArray<T>(payload, keys, { booleanKeys: [], dateKeys });
	for (const item of items) serializeRevivedDates(item, dateKeys);

	return items;
}

function parseStringPayload(payload: string): string[] {
	const parsed = safeParseJson(payload);

	return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
}

/**
 * Payload items with a nested `data` object (cast, crew, images) revive both levels.
 * The SQL builder emits the same `data` keys for every row, so the nested shape is
 * checked only until the first well-shaped `data`; later truncated records are
 * revived as far as their fields go, like the outer items.
 */
function parseNestedPayload<T extends object>(
	payload: string,
	keys: readonly string[],
	dataKeys: readonly string[],
	outerDateKeys: readonly string[],
	dataDateKeys: readonly string[],
): T[] {
	let dataShapeValidated = false;
	return parseJsonRelationArrayWith<T>(payload, keys, (item) => {
		reviveJsonItem(item, { booleanKeys: [], dateKeys: outerDateKeys });
		if (isRecord(item)) serializeRevivedDates(item, outerDateKeys);
		const data = isRecord(item) ? item.data : undefined;
		if (!dataShapeValidated) {
			if (!isRelationItem(data, dataKeys)) return;
			dataShapeValidated = true;
		}
		if (isRecord(data)) {
			reviveJsonItem(data, { booleanKeys: [], dateKeys: dataDateKeys });
			serializeRevivedDates(data, dataDateKeys);
		}
	});
}

/**
 * Fills a relation payload from one detail row. Every field is replaced, not
 * appended: callers pass a fresh `emptyRelationData()` (relations.loader), so
 * pushing into it would only copy each parsed array a second time.
 */
export function applyDetailRelations(target: MetadataRelationData, row: Omit<DetailRelationsRow, "metadataId">): void {
	target.collections = parsePayload<RelationItem<"collections">>(row.collections, collectionKeys, collectionDateKeys);
	target.companies = parsePayload<RelationItem<"companies">>(row.companies, companyKeys, companyDateKeys);
	target.genres = parsePayload<RelationItem<"genres">>(row.genres, genreKeys, genreDateKeys);
	target.keywords = parsePayload<RelationItem<"keywords">>(row.keywords, keywordKeys, keywordDateKeys);
	target.cast = parseNestedPayload<RelationItem<"cast">>(row.cast, castKeys, personKeys, castDateKeys, personDateKeys);
	target.crew = parseNestedPayload<RelationItem<"crew">>(row.crew, crewKeys, personKeys, crewDateKeys, personDateKeys);
	target.images = parseNestedPayload<RelationItem<"images">>(row.images, imagePayloadKeys, imageKeys, [], imageDateKeys);
	target.rating.scores = parsePayload<MetadataRelationData["rating"]["scores"][number]>(row.rating, ratingKeys, ratingDateKeys);
	target.providers = parsePayload<RelationItem<"providers">>(row.providers, providerKeys, providerDateKeys);
	target.lockedFields = parseStringPayload(row.lockedFields);
}
