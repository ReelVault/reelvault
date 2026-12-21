// blocks: ok-file — the snapshot is capped by MAX_CENSUS_SNAPSHOT_BYTES before it is read, and the boot warm runs this in a worker
import { readFileSync, statSync } from "node:fs";

import { MIB } from "@/utils/bytes/bytes.utils";
import {
	RecommendationDocumentFrequencyBuilder,
	type RecommendationDocumentFrequencyParts,
} from "@/utils/recommendation/recommendation-document-frequency.utils";
import {
	RecommendationKeywordConcentrationBuilder,
	type RecommendationKeywordConcentrationParts,
} from "@/utils/recommendation/recommendation-keyword-concentration.utils";
import { safeParseJson } from "@/utils/text/json.utils";
import { isRecord } from "@/utils/types/type.utils";

/** Snapshot document version; a file written by another version is a miss. */
export const CENSUS_SNAPSHOT_VERSION = 1;
/** Well above any plausible feature census, but small enough to bound a hostile or torn file. */
export const MAX_CENSUS_SNAPSHOT_BYTES = 32 * MIB;

/** The warm worker's input: which snapshot file to read. */
export interface CensusSnapshotRequest {
	path: string;
}

/**
 * One persisted snapshot in a structured-cloneable shape: the view classes are
 * rebuilt from these arrays by the consumer, so a worker can hand the built
 * result back without re-running the parse.
 */
export interface CensusSnapshotPayload {
	/** File state the payload was parsed from; a later state is a different snapshot. */
	mtimeMs: number;
	size: number;
	generatedAt: number;
	totalTitles: number;
	globalMeanRating: number;
	documentFrequency: RecommendationDocumentFrequencyParts;
	keywordConcentration: RecommendationKeywordConcentrationParts;
	roleWeights: Array<[string, number]>;
}

/** The warm worker's reply: the built snapshot, or null when the file is absent, oversized or invalid. */
export type CensusSnapshotResponse = CensusSnapshotPayload | null;

function isNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function readDocumentFrequency(value: unknown): RecommendationDocumentFrequencyParts | null {
	if (!Array.isArray(value)) return null;

	const builder = new RecommendationDocumentFrequencyBuilder();
	for (const entry of value) {
		if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !isNumber(entry[1])) return null;
		if (!builder.addKeyed(entry[0], entry[1])) return null;
	}

	return builder.build().toParts();
}

function readKeywordConcentration(value: unknown): RecommendationKeywordConcentrationParts | null {
	if (!Array.isArray(value)) return null;

	const builder = new RecommendationKeywordConcentrationBuilder();
	for (const entry of value) {
		if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !isNumber(entry[1])) return null;
		if (!builder.addKeyed(entry[0], entry[1])) return null;
	}

	return builder.build().toParts();
}

function readRoleWeights(value: unknown): Array<[string, number]> | null {
	if (!Array.isArray(value)) return null;

	const pairs: Array<[string, number]> = [];
	for (const entry of value) {
		if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !isNumber(entry[1])) return null;
		pairs.push([entry[0], entry[1]]);
	}

	return pairs;
}

/**
 * Reads and builds one persisted census snapshot. Synchronous by design: the
 * caller decides where it runs - the request-path fallback on the main thread,
 * the boot warm in a worker. Any read, cap or shape failure is a miss.
 */
export function readCensusSnapshot(path: string): CensusSnapshotPayload | null {
	try {
		const stat = statSync(path);
		// Cap the file before parsing it: a truncated or hostile file must not
		// turn a cache read into a large allocation.
		if (stat.size > MAX_CENSUS_SNAPSHOT_BYTES) return null;

		const parsed = safeParseJson(readFileSync(path, "utf8"));
		if (!isRecord(parsed) || parsed.version !== CENSUS_SNAPSHOT_VERSION) return null;
		if (!(isNumber(parsed.generatedAt) && isNumber(parsed.totalTitles) && isNumber(parsed.globalMeanRating))) return null;

		const documentFrequency = readDocumentFrequency(parsed.documentFrequency);
		const keywordConcentration = readKeywordConcentration(parsed.keywordConcentration);
		const roleWeights = readRoleWeights(parsed.roleWeights);
		if (!(documentFrequency && keywordConcentration && roleWeights)) return null;

		return {
			mtimeMs: stat.mtimeMs,
			size: stat.size,
			generatedAt: parsed.generatedAt,
			totalTitles: parsed.totalTitles,
			globalMeanRating: parsed.globalMeanRating,
			documentFrequency,
			keywordConcentration,
			roleWeights,
		};
	} catch {
		return null;
	}
}
