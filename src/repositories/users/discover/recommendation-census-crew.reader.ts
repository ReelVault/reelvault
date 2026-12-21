import type { MetadataType } from "@reelvault/sdk/common";
import { asc, gt, type SQL, sql } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { createLoopYielder } from "@/utils/async/event-loop.utils";
import { crewRoleWeight, RECOMMENDATION_CREDIT_MIN_ROLE_WEIGHT } from "@/utils/recommendation/recommendation-feature.utils";

import { CENSUS_SLICE_MS, iterateRows, type RecommendationClient } from "./recommendation-census-rows.reader";

/** Rows per page in the chunked crew-weights pass; time-sliced yields inside a page bound the stall, not the page size. */
const CENSUS_PAGE_ROWS = 5_000;

interface RoleGroup {
	type: MetadataType;
	job: string;
	titles: number;
	credits: number;
	typeTitles: number;
}

/** Counts each title of the current job once, both per job and per title type. */
function countJobTitles(
	job: string | undefined,
	titles: ReadonlyMap<string, MetadataType>,
	groups: Map<string, RoleGroup>,
	typeTitleIds: Map<MetadataType, Set<string>>,
): void {
	if (job === undefined) return;

	for (const [metadataId, type] of titles) {
		let ids = typeTitleIds.get(type);
		if (ids === undefined) {
			ids = new Set();
			typeTitleIds.set(type, ids);
		}
		ids.add(metadataId);

		const group = groups.get(`${type}\u0000${job}`);
		if (group !== undefined) group.titles += 1;
	}
}

interface CrewCreditRow {
	job: string;
	metadataId: string;
}

interface CrewRoleWeightAccumulator {
	titlesById: ReadonlyMap<string, MetadataType>;
	groups: Map<string, RoleGroup>;
	typeTitleIds: Map<MetadataType, Set<string>>;
	titles: Map<string, MetadataType>;
	job: string | undefined;
}

function createCrewRoleWeightAccumulator(titlesById: ReadonlyMap<string, MetadataType>): CrewRoleWeightAccumulator {
	return { titlesById, groups: new Map(), typeTitleIds: new Map(), titles: new Map(), job: undefined };
}

/**
 * Folds one crew credit into the running per-job counts. Credits arrive
 * grouped by job, so a job change closes the previous job's titles.
 */
function addCrewCreditRow(accumulator: CrewRoleWeightAccumulator, row: CrewCreditRow): void {
	const type = accumulator.titlesById.get(row.metadataId);
	if (type === undefined) return;

	if (row.job !== accumulator.job) {
		countJobTitles(accumulator.job, accumulator.titles, accumulator.groups, accumulator.typeTitleIds);
		accumulator.titles.clear();
		accumulator.job = row.job;
	}
	accumulator.titles.set(row.metadataId, type);

	const key = `${type}\u0000${row.job}`;
	let group = accumulator.groups.get(key);
	if (group === undefined) {
		group = { type, job: row.job, titles: 0, credits: 0, typeTitles: 0 };
		accumulator.groups.set(key, group);
	}
	group.credits += 1;
}

/** Turns the accumulated counts into the kept job weights, each job at its best title type. */
function finishCrewRoleWeights(accumulator: CrewRoleWeightAccumulator): Map<string, number> {
	countJobTitles(accumulator.job, accumulator.titles, accumulator.groups, accumulator.typeTitleIds);

	const weights = new Map<string, number>();
	for (const group of accumulator.groups.values()) {
		group.typeTitles = accumulator.typeTitleIds.get(group.type)?.size ?? 0;
		const weight = crewRoleWeight(group.titles, group.typeTitles, group.credits);
		if (weight < RECOMMENDATION_CREDIT_MIN_ROLE_WEIGHT) continue;

		weights.set(group.job, Math.max(weights.get(group.job) ?? 0, weight));
	}

	return weights;
}

function readTitleTypes(client: RecommendationClient): Map<string, MetadataType> {
	return new Map(
		client
			.select({ id: schema.metadata.id, type: schema.metadata.type })
			.from(schema.metadata)
			.all()
			.map((row): [string, MetadataType] => [row.id, row.type]),
	);
}

/**
 * Every crew credit streamed in (job, person, title) order: the
 * `metadata_crew_job_person_metadata_idx` covering index serves the order, so
 * credits arrive grouped by job without the temp B-tree a SQL GROUP BY needs
 * on a 477k-row catalog, and without materializing every row first. Within a
 * job, titles are deduplicated in memory by the accumulator.
 */
function* iterateCrewCredits(client: RecommendationClient): Generator<CrewCreditRow> {
	yield* iterateRows<CrewCreditRow>(
		client,
		sql`
			SELECT ${schema.metadataCrew.job} AS job, ${schema.metadataCrew.metadataId} AS metadataId
			FROM ${schema.metadataCrew}
			ORDER BY ${schema.metadataCrew.job} ASC, ${schema.metadataCrew.personId} ASC, ${schema.metadataCrew.metadataId} ASC
		`,
	);
}

/** Weight of every crew job worth keeping, computed per title type and kept at its best type. */
export function readCrewRoleWeights(client: RecommendationClient): Map<string, number> {
	const accumulator = createCrewRoleWeightAccumulator(readTitleTypes(client));
	for (const row of iterateCrewCredits(client)) addCrewCreditRow(accumulator, row);

	return finishCrewRoleWeights(accumulator);
}

interface CrewCreditPageRow extends CrewCreditRow {
	personId: string;
}

/**
 * Chunked variant of `readCrewRoleWeights` for the background census refresh:
 * the same accumulator, but credits are read one keyset page at a time under
 * the covering job index, yielding between pages — reading every credit with
 * `.all()` first would hold the event loop for the whole scan before the
 * first yield.
 */
export async function readCrewRoleWeightsChunked(client: RecommendationClient): Promise<Map<string, number>> {
	const yieldLoop = createLoopYielder(CENSUS_SLICE_MS, { checkEvery: 100, primitive: "turn" });
	const accumulator = createCrewRoleWeightAccumulator(readTitleTypes(client));
	await yieldLoop();

	let cursor: CrewCreditPageRow | undefined;
	for (;;) {
		let afterCursor: SQL | undefined;
		if (cursor !== undefined) {
			afterCursor = gt(
				sql`(${schema.metadataCrew.job}, ${schema.metadataCrew.personId}, ${schema.metadataCrew.metadataId})`,
				sql`(${cursor.job}, ${cursor.personId}, ${cursor.metadataId})`,
			);
		}
		const page: CrewCreditPageRow[] = await client
			.select({ job: schema.metadataCrew.job, personId: schema.metadataCrew.personId, metadataId: schema.metadataCrew.metadataId })
			.from(schema.metadataCrew)
			.where(afterCursor)
			.orderBy(asc(schema.metadataCrew.job), asc(schema.metadataCrew.personId), asc(schema.metadataCrew.metadataId))
			.limit(CENSUS_PAGE_ROWS);

		for (const row of page) {
			addCrewCreditRow(accumulator, row);
			const handedBack = yieldLoop();
			if (handedBack) await handedBack;
		}
		if (page.length < CENSUS_PAGE_ROWS) break;

		cursor = page.at(-1);
		await yieldLoop();
	}

	return finishCrewRoleWeights(accumulator);
}
