import type { MetadataWithRelation } from "@reelvault/sdk/common";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { findTop10Ranking, type Top10Ranking, type Top10Type, type Top10Window } from "@/repositories/users/discover/discover-top10.reader";
import { parseImageTypes } from "@/services/catalog/metadata/records/catalog-reads.reader";
import { ratingPredicateForProfile } from "@/services/users/ratings/content-rating.service";
import { clamp } from "@/utils/math/math.utils";

/** Short enough that a freshly finished title reaches the list quickly. */
export const TOP10_CACHE_MAX_AGE_SECONDS = 60;

export interface Top10Query {
	window: Top10Window;
	type?: Top10Type | undefined;
	limit?: number | undefined;
	fields?: string | undefined;
	imageTypes?: string | undefined;
	/** Include names the route parsed, when the route calls; absent for direct callers, which keep the full card. */
	included?: ReadonlySet<string> | undefined;
}

/** Relations an unprojected card read has always carried; a projected read loads no others. */
const CARD_RELATIONS: ReadonlySet<string> = new Set(["images", "genres", "rating"]);

export interface Top10Item {
	rank: number;
	plays: number;
	metadata: MetadataWithRelation;
}

export interface Top10Result {
	window: Top10Window;
	since: string;
	generatedAt: string;
	items: Top10Item[];
}

async function getTop10(query: Top10Query, nowMs: number = Date.now(), profileId?: string): Promise<Top10Result> {
	const imageTypes = parseImageTypes(query.imageTypes);
	const limit = clamp(query.limit ?? 10, 1, 50);
	const ranking: Top10Ranking = await findTop10Ranking({ window: query.window, type: query.type, limit, nowMs });

	if (ranking.rows.length === 0) {
		return { window: query.window, since: ranking.since.toISOString(), generatedAt: new Date(nowMs).toISOString(), items: [] };
	}

	const fields = parseFields({ fields: query.fields });
	// The route prunes every relation but included images/genres, so for that caller they never load; direct callers keep the card relations above.
	const included = query.included;
	const relations = included ? new Set(["images", "genres", "rating"].filter((name) => included.has(name))) : CARD_RELATIONS;
	// One batched card read covers the whole page, projected to the caller's fields; `contentRating` rides along for the filter below and the projection after it strips it when unrequested.
	const cards = await metadataRepository.findManyByIdsWithRelations(
		ranking.rows.map((row) => row.metadataId),
		undefined,
		{ fields, imageTypes, requiredFields: ["contentRating"], relations },
	);
	const byId = new Map(cards.map((card) => [card.id, card]));
	const allowed = await ratingPredicateForProfile<MetadataWithRelation>(profileId, (card) => card.contentRating);
	// Ratings are filtered before field projection, as on the other discover lists.
	const items: Top10Item[] = [];
	for (const row of ranking.rows) {
		const metadata = byId.get(row.metadataId);
		if (!(metadata && allowed(metadata))) continue;

		items.push({ rank: items.length + 1, plays: row.plays, metadata: applyFields(metadata, fields) });
	}

	return { window: query.window, since: ranking.since.toISOString(), generatedAt: new Date(nowMs).toISOString(), items };
}

export const discoverTop10Service = { getTop10 };
