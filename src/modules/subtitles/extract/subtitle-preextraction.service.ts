import { isBitmapSubtitleFormat } from "@/modules/subtitles/content/subtitle-formats.utils";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { MIB } from "@/utils/bytes/bytes.utils";
import type { SubtitleExtractionResult, SubtitleExtractionTrack } from "./subtitle-extractor.service";

/** A scan can add tens of thousands of tracks; one pass extracts a small slice. */
const CANDIDATE_LIMIT = 200;
/** How far one pass may look for uncached tracks before yielding to the next scheduled pass. */
const CANDIDATE_SCAN_LIMIT = 2_000;
const EXTRACTION_LIMIT = 8;
const VTT_BUDGET_BYTES = 128 * MIB;

export interface PreExtractCandidate {
	id: string;
	mediaFileId: string;
	streamIndex: number | null;
	format: string;
	/** The media file's path, or null when the media file row is gone. */
	mediaFilePath: string | null;
}

export interface SubtitlePreExtractionDependencies {
	findCandidates: (limit: number, offset?: number) => Promise<PreExtractCandidate[]>;
	hasCachedVtt: (subtitleId: string, mediaFilePath: string) => Promise<boolean>;
	extract: (subtitleId: string, mediaFilePath: string, streamIndex: number, signal?: AbortSignal) => Promise<unknown>;
	/** Extracts all text tracks of one file in a single FFmpeg spawn when the caller supports it. */
	extractBatch?: (
		mediaFilePath: string,
		tracks: readonly SubtitleExtractionTrack[],
		signal?: AbortSignal,
	) => Promise<readonly SubtitleExtractionResult[]>;
	/** Bytes already held by extracted VTT files; the pass is skipped once this reaches the budget. */
	cachedVttBytes: () => Promise<number>;
	getConcurrency: () => number;
}

export interface PreExtractionResult {
	extracted: number;
	skipped: number;
}

interface PreparedTarget {
	candidate: PreExtractCandidate;
	mediaFilePath: string;
}

function isExtractable(candidate: PreExtractCandidate): boolean {
	return candidate.streamIndex !== null && candidate.streamIndex >= 0 && !isBitmapSubtitleFormat(candidate.format);
}

/**
 * Walks the deterministic candidate order until eight uncached tracks are found.
 * Checking the cache before slicing is what moves the next pass past the tracks
 * an earlier pass already warmed.
 */
async function collectTargets(
	dependencies: SubtitlePreExtractionDependencies,
	signal?: AbortSignal,
): Promise<{ targets: PreparedTarget[]; fetched: number }> {
	const targets: PreparedTarget[] = [];
	let fetched = 0;
	let offset = 0;

	while (targets.length < EXTRACTION_LIMIT && fetched < CANDIDATE_SCAN_LIMIT) {
		throwIfAborted(signal);
		const page = await dependencies.findCandidates(CANDIDATE_LIMIT, offset);
		if (page.length === 0) break;
		fetched += page.length;

		for (const candidate of page) {
			if (targets.length >= EXTRACTION_LIMIT) break;
			throwIfAborted(signal);
			if (!isExtractable(candidate)) continue;

			const mediaFilePath = candidate.mediaFilePath;
			if (!mediaFilePath || (await dependencies.hasCachedVtt(candidate.id, mediaFilePath))) continue;

			targets.push({ candidate, mediaFilePath });
		}

		if (page.length < CANDIDATE_LIMIT) break;
		offset += page.length;
	}

	return { targets, fetched };
}

/**
 * Warms the WebVTT disk cache for text embedded tracks after a library scan.
 * Bitmap tracks cannot be served as text and are never queued; in-flight
 * extraction is deduplicated by the extractor itself.
 */
export async function preExtractTextSubtitles(
	dependencies: SubtitlePreExtractionDependencies,
	signal?: AbortSignal,
): Promise<PreExtractionResult> {
	throwIfAborted(signal);
	if ((await dependencies.cachedVttBytes()) >= VTT_BUDGET_BYTES) return { extracted: 0, skipped: CANDIDATE_LIMIT };

	const { targets, fetched } = await collectTargets(dependencies, signal);
	let extracted = 0;

	const extractBatch = dependencies.extractBatch;
	if (extractBatch) {
		const groups = new Map<string, SubtitleExtractionTrack[]>();
		for (const { candidate, mediaFilePath } of targets) {
			const streamIndex = candidate.streamIndex;
			if (streamIndex === null || streamIndex < 0) continue;

			const tracks = groups.get(mediaFilePath);
			if (tracks) tracks.push({ subtitleId: candidate.id, streamIndex });
			else groups.set(mediaFilePath, [{ subtitleId: candidate.id, streamIndex }]);
		}

		await mapConcurrent(
			[...groups],
			dependencies.getConcurrency(),
			async ([mediaFilePath, tracks]) => {
				throwIfAborted(signal);
				const results = await extractBatch(mediaFilePath, tracks, signal);
				for (const result of results) {
					if (result.status === "extracted") extracted++;
				}
			},
			signal,
		);

		return { extracted, skipped: fetched - extracted };
	}

	await mapConcurrent(
		targets,
		dependencies.getConcurrency(),
		async ({ candidate, mediaFilePath }) => {
			throwIfAborted(signal);
			const streamIndex = candidate.streamIndex;
			if (streamIndex === null || streamIndex < 0) return;

			await dependencies.extract(candidate.id, mediaFilePath, streamIndex, signal);
			extracted++;
		},
		signal,
	);

	return { extracted, skipped: fetched - extracted };
}
