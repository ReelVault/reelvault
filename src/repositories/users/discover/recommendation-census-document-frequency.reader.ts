import type { SQLQueryBindings } from "bun:sqlite";

import { sql } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { iterateRows, type RecommendationClient, sqliteDialect } from "./recommendation-census-rows.reader";

/** One branch row of the census: a feature id and how many titles carry it. */
export interface DocumentFrequencyRow {
	id: string;
	df: number;
}

// Genre, keyword and collection junction PKs are (metadata_id, feature_id), so COUNT(*) is the
// document frequency; cast's PK includes role, so a person can be billed twice on one title.
// Each branch is its own streamed query, run in the same order by both censuses; GROUP BY emits
// ids sorted, which the document-frequency builder relies on (and verifies).
export function* readGenreDocumentFrequency(client: RecommendationClient): Generator<DocumentFrequencyRow> {
	yield* iterateRows<DocumentFrequencyRow>(
		client,
		sql`
			SELECT ${schema.metadataGenres.genreId} AS id, COUNT(*) AS df
			FROM ${schema.metadataGenres}
			GROUP BY ${schema.metadataGenres.genreId}
		`,
	);
}

export function* readKeywordDocumentFrequency(client: RecommendationClient): Generator<DocumentFrequencyRow> {
	yield* iterateRows<DocumentFrequencyRow>(
		client,
		sql`
			SELECT ${schema.metadataKeywords.keywordId} AS id, COUNT(*) AS df
			FROM ${schema.metadataKeywords}
			GROUP BY ${schema.metadataKeywords.keywordId}
		`,
	);
}

export function* readCastDocumentFrequency(client: RecommendationClient): Generator<DocumentFrequencyRow> {
	yield* iterateRows<DocumentFrequencyRow>(
		client,
		sql`
			SELECT ${schema.metadataCast.personId} AS id,
				COUNT(DISTINCT ${schema.metadataCast.metadataId}) AS df
			FROM ${schema.metadataCast}
			GROUP BY ${schema.metadataCast.personId}
		`,
	);
}

interface CrewPairRow {
	personId: string;
	metadataId: string;
}

interface CrewPairHead extends CrewPairRow {
	rows: Iterator<CrewPairRow>;
	done: boolean;
}

/** Advances one merged crew stream to its next (person, title) pair and returns it. */
function advanceCrewHead(head: CrewPairHead): CrewPairHead {
	const next = head.rows.next();
	head.done = next.done ?? false;
	if (!next.done) {
		head.personId = next.value.personId;
		head.metadataId = next.value.metadataId;
	}

	return head;
}

/**
 * Document frequency per person over the kept jobs, by merging the per-job
 * streams: each slice arrives sorted by (person, title) under the covering
 * job index, so a run of one person's pairs counts their distinct titles and
 * a pair under two kept jobs (adjacent in the merge) counts once, with no
 * per-person title sets retained.
 */
export function* readCrewDocumentFrequency(client: RecommendationClient, keptJobs: readonly string[]): Generator<DocumentFrequencyRow> {
	const firstJob = keptJobs[0] ?? "";

	const { sql: text } = sqliteDialect.sqlToQuery(sql`
		SELECT ${schema.metadataCrew.personId} AS personId, ${schema.metadataCrew.metadataId} AS metadataId
		FROM ${schema.metadataCrew}
		WHERE ${schema.metadataCrew.job} = ${firstJob}
		ORDER BY ${schema.metadataCrew.personId} ASC, ${schema.metadataCrew.metadataId} ASC
	`);
	const heads: CrewPairHead[] = keptJobs.map((job) =>
		advanceCrewHead({
			rows: client.$client.prepare<CrewPairRow, SQLQueryBindings[]>(text).iterate(job),
			personId: "",
			metadataId: "",
			done: true,
		}),
	);

	let personId = "";
	let titles = 0;
	for (;;) {
		const minHead = leastCrewHead(heads);
		if (minHead === undefined) break;

		const pairPersonId = minHead.personId;
		advanceCrewHeadsPast(heads, minHead.personId, minHead.metadataId);

		if (pairPersonId === personId) {
			titles += 1;
		} else {
			if (titles > 0) yield { id: personId, df: titles };
			personId = pairPersonId;
			titles = 1;
		}
	}
	if (titles > 0) yield { id: personId, df: titles };
}

/** The head carrying the smallest (person, title) pair, or undefined when every stream is exhausted. */
function leastCrewHead(heads: readonly CrewPairHead[]): CrewPairHead | undefined {
	let least: CrewPairHead | undefined;
	for (const head of heads) {
		if (head.done) continue;
		if (least === undefined || head.personId < least.personId || (head.personId === least.personId && head.metadataId < least.metadataId)) {
			least = head;
		}
	}

	return least;
}

/** Advances every stream carrying the given pair, so a pair credited under several kept jobs is counted once. */
function advanceCrewHeadsPast(heads: readonly CrewPairHead[], personId: string, metadataId: string): void {
	for (const head of heads) {
		while (!head.done && head.personId === personId && head.metadataId === metadataId) advanceCrewHead(head);
	}
}

export function* readCollectionDocumentFrequency(client: RecommendationClient): Generator<DocumentFrequencyRow> {
	yield* iterateRows<DocumentFrequencyRow>(
		client,
		sql`
			SELECT ${schema.metadataCollections.collectionId} AS id, COUNT(*) AS df
			FROM ${schema.metadataCollections}
			GROUP BY ${schema.metadataCollections.collectionId}
		`,
	);
}
