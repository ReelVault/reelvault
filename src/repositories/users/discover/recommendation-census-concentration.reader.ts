import { sql } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { createLoopYielder } from "@/utils/async/event-loop.utils";
import type { RecommendationDocumentFrequency } from "@/utils/recommendation/recommendation-document-frequency.utils";
import { keywordGenreConcentration, type RecommendationFeatureStats } from "@/utils/recommendation/recommendation-feature.utils";
import { RecommendationKeywordConcentrationBuilder } from "@/utils/recommendation/recommendation-keyword-concentration.utils";

import { CENSUS_SLICE_MS, forEachRowYielding, iterateRows, type RecommendationClient } from "./recommendation-census-rows.reader";

function readGlobalMeanRating(client: RecommendationClient): number {
	const meanRow = client.get<{ mean: number | null }>(sql`
		SELECT AVG(${schema.metadataRatings.value} / ${schema.metadataRatings.maxValue} * 10) AS mean
		FROM ${schema.metadataRatings}
		WHERE ${schema.metadataRatings.votes} > 0 AND ${schema.metadataRatings.maxValue} > 0
	`);

	return meanRow?.mean ?? 6.5;
}

interface MetadataGenreRow {
	metadataId: string;
	genreId: string;
}

interface MetadataKeywordRow {
	metadataId: string;
	keywordId: string;
}

function* iterateMetadataGenreRows(client: RecommendationClient): Generator<MetadataGenreRow> {
	yield* iterateRows<MetadataGenreRow>(
		client,
		sql`
			SELECT ${schema.metadataGenres.metadataId} AS metadataId, ${schema.metadataGenres.genreId} AS genreId
			FROM ${schema.metadataGenres}
		`,
	);
}

function* iterateMetadataKeywordRows(client: RecommendationClient): Generator<MetadataKeywordRow> {
	yield* iterateRows<MetadataKeywordRow>(
		client,
		sql`
			SELECT ${schema.metadataKeywords.metadataId} AS metadataId, ${schema.metadataKeywords.keywordId} AS keywordId
			FROM ${schema.metadataKeywords}
		`,
	);
}

/** Folds one genre junction row into the per-title genre lists. Shared by both censuses. */
function addMetadataGenreRow(genreIdsByMetadata: Map<string, string[]>, row: MetadataGenreRow): void {
	let ids = genreIdsByMetadata.get(row.metadataId);
	if (ids === undefined) {
		ids = [];
		genreIdsByMetadata.set(row.metadataId, ids);
	}
	ids.push(row.genreId);
}

/** Folds one keyword junction row into the per-keyword genre counts. Shared by both censuses. */
function addMetadataKeywordRow(
	genresByKeyword: Map<string, Map<string, number>>,
	genreIdsByMetadata: ReadonlyMap<string, readonly string[]>,
	row: MetadataKeywordRow,
): void {
	const genreIds = genreIdsByMetadata.get(row.metadataId);
	if (genreIds === undefined) return;

	let counts = genresByKeyword.get(row.keywordId);
	if (counts === undefined) {
		counts = new Map();
		genresByKeyword.set(row.keywordId, counts);
	}
	for (const genreId of genreIds) counts.set(genreId, (counts.get(genreId) ?? 0) + 1);
}

function addKeywordConcentration(
	keywordConcentration: RecommendationKeywordConcentrationBuilder,
	keywordId: string,
	counts: ReadonlyMap<string, number>,
): void {
	keywordConcentration.add(keywordId, keywordGenreConcentration(counts));
}

export interface CensusParts {
	totalTitles: number;
	documentFrequency: RecommendationDocumentFrequency;
	roleWeights: ReadonlyMap<string, number>;
}

export function finishRecommendationFeatureStats(client: RecommendationClient, parts: CensusParts): RecommendationFeatureStats {
	// The genre junction is small enough to hold in memory. Streaming the larger
	// keyword junction and counting each (keyword, genre) pair in a map avoids the
	// temp B-tree that GROUP BY builds over the 59k joined rows in SQL. Both
	// junction PKs make (keyword, metadata) and (genre, metadata) unique, so a
	// plain increment is the same per pair.
	const genreIdsByMetadata = new Map<string, string[]>();
	for (const row of iterateMetadataGenreRows(client)) addMetadataGenreRow(genreIdsByMetadata, row);

	const genresByKeyword = new Map<string, Map<string, number>>();
	for (const row of iterateMetadataKeywordRows(client)) addMetadataKeywordRow(genresByKeyword, genreIdsByMetadata, row);

	const concentrationBuilder = new RecommendationKeywordConcentrationBuilder();
	for (const [keywordId, counts] of genresByKeyword) addKeywordConcentration(concentrationBuilder, keywordId, counts);

	return {
		totalTitles: parts.totalTitles,
		documentFrequency: parts.documentFrequency,
		globalMeanRating: readGlobalMeanRating(client),
		keywordConcentration: concentrationBuilder.build(),
		roleWeights: parts.roleWeights,
	};
}

export async function finishRecommendationFeatureStatsChunked(
	client: RecommendationClient,
	parts: CensusParts,
): Promise<RecommendationFeatureStats> {
	const globalMeanRating = readGlobalMeanRating(client);
	const yieldLoop = createLoopYielder(CENSUS_SLICE_MS, { primitive: "turn" });

	const genreIdsByMetadata = new Map<string, string[]>();
	// awaits: sequential — the genre branch finishes before the keyword branch reads the genre lists it built
	await forEachRowYielding(iterateMetadataGenreRows(client), (row) => addMetadataGenreRow(genreIdsByMetadata, row));

	await yieldLoop();
	const genresByKeyword = new Map<string, Map<string, number>>();
	await forEachRowYielding(iterateMetadataKeywordRows(client), (row) => addMetadataKeywordRow(genresByKeyword, genreIdsByMetadata, row));

	const concentrationBuilder = new RecommendationKeywordConcentrationBuilder();
	await forEachRowYielding([...genresByKeyword], ([keywordId, counts]) => addKeywordConcentration(concentrationBuilder, keywordId, counts));

	return {
		totalTitles: parts.totalTitles,
		documentFrequency: parts.documentFrequency,
		globalMeanRating,
		keywordConcentration: concentrationBuilder.build(),
		roleWeights: parts.roleWeights,
	};
}
