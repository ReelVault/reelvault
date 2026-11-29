import { MIB } from "@/utils/bytes.utils";
import { throwIfAborted } from "@/utils/cancellation.utils";
import { mapConcurrent } from "@/utils/promise.utils";
import type { SubtitleExtractionResult, SubtitleExtractionTrack } from "./subtitle-extractor.service";
import { isBitmapSubtitleFormat } from "./subtitle-formats.utils";

/** A scan can add tens of thousands of tracks; one pass extracts a small slice. */
const CANDIDATE_LIMIT = 200;
const EXTRACTION_LIMIT = 8;
const VTT_BUDGET_BYTES = 128 * MIB;

export interface PreExtractCandidate {
	id: string;
	mediaFileId: string;
	streamIndex: number | null;
	format: string;
}

export interface SubtitlePreExtractionDependencies {
	findCandidates: (limit: number) => Promise<PreExtractCandidate[]>;
	findMediaFilePath: (mediaFileId: string) => Promise<string | null | undefined>;
	hasCachedVtt: (subtitleId: string) => Promise<boolean>;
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

	const candidates = await dependencies.findCandidates(CANDIDATE_LIMIT);
	const targets = candidates
		.filter((candidate) => candidate.streamIndex !== null && candidate.streamIndex >= 0 && !isBitmapSubtitleFormat(candidate.format))
		.slice(0, EXTRACTION_LIMIT);
	let extracted = 0;

	const extractBatch = dependencies.extractBatch;
	if (extractBatch) {
		const resolved = await Promise.all(
			targets.map(async (candidate) => {
				const streamIndex = candidate.streamIndex;
				if (streamIndex === null || streamIndex < 0) return null;

				const [mediaFilePath, cached] = await Promise.all([
					dependencies.findMediaFilePath(candidate.mediaFileId),
					dependencies.hasCachedVtt(candidate.id),
				]);
				if (!mediaFilePath || cached) return null;

				return { mediaFilePath, subtitleId: candidate.id, streamIndex };
			}),
		);
		const groups = new Map<string, SubtitleExtractionTrack[]>();
		for (const item of resolved) {
			if (!item) continue;

			const tracks = groups.get(item.mediaFilePath);
			if (tracks) tracks.push({ subtitleId: item.subtitleId, streamIndex: item.streamIndex });
			else groups.set(item.mediaFilePath, [{ subtitleId: item.subtitleId, streamIndex: item.streamIndex }]);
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

		return { extracted, skipped: candidates.length - extracted };
	}

	await mapConcurrent(
		targets,
		dependencies.getConcurrency(),
		async (candidate) => {
			throwIfAborted(signal);
			const streamIndex = candidate.streamIndex;
			if (streamIndex === null || streamIndex < 0) return;

			const mediaFilePath = await dependencies.findMediaFilePath(candidate.mediaFileId);
			if (!mediaFilePath || (await dependencies.hasCachedVtt(candidate.id))) return;

			await dependencies.extract(candidate.id, mediaFilePath, streamIndex, signal);
			extracted++;
		},
		signal,
	);

	return { extracted, skipped: candidates.length - extracted };
}
