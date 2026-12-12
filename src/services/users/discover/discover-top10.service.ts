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
}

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

	// One batched card read covers the whole page, including its relations.
	const cards = await metadataRepository.findManyByIdsWithRelations(
		ranking.rows.map((row) => row.metadataId),
		undefined,
		{ imageTypes },
	);
	const byId = new Map(cards.map((card) => [card.id, card]));
	const allowed = await ratingPredicateForProfile<MetadataWithRelation>(profileId, (card) => card.contentRating);
	// Ratings are filtered before field projection, as on the other discover lists.
	const fields = parseFields({ fields: query.fields });
	const items: Top10Item[] = [];
	for (const row of ranking.rows) {
		const metadata = byId.get(row.metadataId);
		if (!(metadata && allowed(metadata))) continue;

		items.push({ rank: items.length + 1, plays: row.plays, metadata: applyFields(metadata, fields) });
	}

	return { window: query.window, since: ranking.since.toISOString(), generatedAt: new Date(nowMs).toISOString(), items };
}

export const discoverTop10Service = { getTop10 };
