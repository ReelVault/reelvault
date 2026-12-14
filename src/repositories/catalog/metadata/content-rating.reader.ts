import { and, asc, count, desc, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";

export interface RatedCardKey {
	id: string;
	type: "movie" | "episode";
}

/**
 * One batched rating lookup for discovery cards. Movie cards carry metadata ids;
 * episode cards carry episode ids, so their ceiling is the parent show's rating.
 * Missing ids stay absent from the map and are handled as unrated by the policy.
 */
export async function findCardContentRatings(
	cards: readonly RatedCardKey[],
	tx?: DatabaseTransaction,
): Promise<Map<string, string | null>> {
	const movieIds = cards.filter((card) => card.type === "movie").map((card) => card.id);
	const episodeIds = cards.filter((card) => card.type === "episode").map((card) => card.id);
	const ratings = new Map<string, string | null>();

	const movieRows = await mapChunked(
		movieIds,
		async (ids) =>
			await databaseFactory
				.getClient({ tx })
				.select({ id: schema.metadata.id, contentRating: schema.metadata.contentRating })
				.from(schema.metadata)
				.where(inArray(schema.metadata.id, ids)),
	);
	for (const row of movieRows) ratings.set(row.id, row.contentRating);

	const episodeRows = await mapChunked(
		episodeIds,
		async (ids) =>
			await databaseFactory
				.getClient({ tx })
				.select({ id: schema.episodes.id, contentRating: schema.metadata.contentRating })
				.from(schema.episodes)
				.innerJoin(schema.seasons, eq(schema.seasons.id, schema.episodes.seasonId))
				.innerJoin(schema.metadata, eq(schema.metadata.id, schema.seasons.metadataId))
				.where(inArray(schema.episodes.id, ids)),
	);
	for (const row of episodeRows) ratings.set(row.id, row.contentRating);

	return ratings;
}

/** Every distinct non-empty rating in the catalog with its title count, most common first. */
export async function countContentRatings(): Promise<Array<{ value: string; titleCount: number }>> {
	// The policy compares trimmed ratings; the editor's suggestions must name the
	// same values a policy will match, not a padded catalog spelling.
	const rating = sql<string>`trim(${schema.metadata.contentRating})`;
	const rows = await databaseFactory
		.getClient()
		.select({ value: rating, titleCount: count() })
		.from(schema.metadata)
		.where(and(isNotNull(schema.metadata.contentRating), ne(rating, "")))
		.groupBy(rating)
		.orderBy(desc(count()), asc(rating));

	return rows.flatMap((row) => (row.value ? [{ value: row.value, titleCount: row.titleCount }] : []));
}
