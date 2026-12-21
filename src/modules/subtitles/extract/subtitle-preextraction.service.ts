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
/** Disk budget for extracted VTTs; a pass whose scan reaches it extracts nothing. */
export const VTT_BUDGET_BYTES = 128 * MIB;

export interface PreExtractCandidate {
	id: string;
	mediaFileId: string;
	streamIndex: number | null;
	format: string;
	/** The media file's path, or null when the media file row is gone. */
	mediaFilePath: string | null;
}

/** One scan of the VTT cache roots: the files found there and their total size. */
export interface CachedVttIndex {
	/** Paths of every extracted VTT file under the scanned roots. */
	paths: ReadonlySet<string>;
	/** Bytes held by those files; the pass is skipped once this reaches the budget. */
	bytes: number;
}

/** One place an extracted rendition may live, and the directory it must stay inside. */
export interface VttLocation {
	readonly path: string;
	readonly root: string;
}

/** Every cache location of one rendition, plus the sidecar-folder location the scan may miss. */
export interface ResolvedVttLocations {
	readonly locations: readonly VttLocation[];
	readonly sidecar: VttLocation | undefined;
}

/** Per-video location resolver; resolving one video's directories is paid once per pass, not per track. */
export interface VttLocationsResolver {
	locationsFor: (subtitleId: string) => ResolvedVttLocations;
}

/** Position of the last candidate a pass scanned; the next pass resumes after it. */
export interface CandidateCursor {
	mediaFileId: string;
	streamIndex: number | null;
	id: string;
}

/**
 * Resume point of the candidate walk, owned by the caller across passes. A
 * pass advances it after the last candidate it scanned and clears it once the
 * walk reaches the end, so the next pass starts over instead of permanently
 * skipping a track whose cached VTT was evicted or whose extraction failed.
 * It is deliberately in-process: a persisted cursor could skip tracks inserted
 * before it after a restart, while starting over only re-reads the prefix the
 * cache already answers.
 */
export interface CandidateWalkCursor {
	position: CandidateCursor | undefined;
}

export interface SubtitlePreExtractionDependencies {
	findCandidates: (limit: number, after?: CandidateCursor) => Promise<PreExtractCandidate[]>;
	/** Confines a stored media path to the active library roots before it reaches ffmpeg or sidecar paths. */
	resolveMediaFilePath: (mediaFilePath: string) => Promise<string | undefined>;
	/** Scans every cache root once per pass, replacing the per-candidate probes and the separate byte tally. */
	scanCachedVtt: () => Promise<CachedVttIndex>;
	/**
	 * Resolves a video's cache directories once. The pass memoizes the
	 * resolver per media file, so tracks of one file (candidates arrive
	 * ordered by media file) share the path-key hash and directory joins.
	 */
	vttLocationsFor: (mediaFilePath: string) => VttLocationsResolver;
	/**
	 * Probe for the sidecar location only, handed the location the resolver
	 * already computed. The scan covers the legacy and central locations and
	 * the sidecar folders built from the indexed media files; a video whose
	 * folder was not handed to the scan still needs this one bounded exists
	 * probe after a scan miss.
	 */
	hasSidecarCachedVtt: (sidecarLocation: VttLocation) => Promise<boolean>;
	extract: (subtitleId: string, mediaFilePath: string, streamIndex: number, signal?: AbortSignal) => Promise<unknown>;
	/** Extracts all text tracks of one file in a single FFmpeg spawn when the caller supports it. */
	extractBatch?: (
		mediaFilePath: string,
		tracks: readonly SubtitleExtractionTrack[],
		signal?: AbortSignal,
	) => Promise<readonly SubtitleExtractionResult[]>;
	getConcurrency: () => number;
	/** Resume point shared by consecutive passes; see {@link CandidateWalkCursor}. */
	cursor: CandidateWalkCursor;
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

/** The confined media path of an extractable candidate, or undefined when it cannot be used. */
async function resolvedCandidatePath(
	dependencies: SubtitlePreExtractionDependencies,
	candidate: PreExtractCandidate,
	confinedPaths: Map<string, Promise<string | undefined>>,
): Promise<string | undefined> {
	if (!(isExtractable(candidate) && candidate.mediaFilePath)) return undefined;

	const memoized = confinedPaths.get(candidate.mediaFilePath);
	if (memoized) return await memoized;

	// Confinement realpaths every library root and the file itself, so it is
	// paid once per media file, not once per track: candidates are ordered by
	// media file, so a video's tracks are adjacent.
	const pending = dependencies.resolveMediaFilePath(candidate.mediaFilePath);
	confinedPaths.set(candidate.mediaFilePath, pending);

	return await pending;
}

/** The memoized resolver for one media file, resolving its directories on first use in the pass. */
function resolverFor(
	resolvers: Map<string, VttLocationsResolver>,
	dependencies: SubtitlePreExtractionDependencies,
	mediaFilePath: string,
): VttLocationsResolver {
	const existing = resolvers.get(mediaFilePath);
	if (existing) return existing;

	const resolver = dependencies.vttLocationsFor(mediaFilePath);
	resolvers.set(mediaFilePath, resolver);

	return resolver;
}

/** Whether any scanned location holds the rendition, or the sidecar probe still finds it. */
async function isCachedVtt(
	dependencies: SubtitlePreExtractionDependencies,
	index: CachedVttIndex,
	resolver: VttLocationsResolver,
	subtitleId: string,
): Promise<boolean> {
	const resolved = resolver.locationsFor(subtitleId);
	if (resolved.locations.some((location) => index.paths.has(location.path))) return true;
	if (!resolved.sidecar) return false;

	return await dependencies.hasSidecarCachedVtt(resolved.sidecar);
}

/**
 * Walks the deterministic candidate order until eight uncached tracks are found,
 * resuming after the last candidate the previous pass scanned. Checking the
 * cache before slicing is what moves the next pass past the tracks an earlier
 * pass already warmed. A candidate is cached when any of its locations is in
 * the scanned index, or when the sidecar probe (for the one location the scan
 * roots cannot cover) still finds its rendition.
 */
async function collectTargets(
	dependencies: SubtitlePreExtractionDependencies,
	index: CachedVttIndex,
	signal?: AbortSignal,
): Promise<{ targets: PreparedTarget[]; fetched: number }> {
	const targets: PreparedTarget[] = [];
	// One resolver per distinct media file in this pass: candidates are
	// ordered by media file, so most tracks reuse the previous file's entry.
	const resolvers = new Map<string, VttLocationsResolver>();
	const confinedPaths = new Map<string, Promise<string | undefined>>();
	const { cursor } = dependencies;
	let fetched = 0;

	while (targets.length < EXTRACTION_LIMIT && fetched < CANDIDATE_SCAN_LIMIT) {
		throwIfAborted(signal);
		const page = await dependencies.findCandidates(CANDIDATE_LIMIT, cursor.position);
		if (page.length === 0) {
			cursor.position = undefined;
			break;
		}
		fetched += page.length;

		let scanned: PreExtractCandidate | undefined;
		for (const candidate of page) {
			if (targets.length >= EXTRACTION_LIMIT) break;
			throwIfAborted(signal);
			scanned = candidate;
			const mediaFilePath = await resolvedCandidatePath(dependencies, candidate, confinedPaths);
			if (mediaFilePath === undefined) continue;

			const resolver = resolverFor(resolvers, dependencies, mediaFilePath);

			if (await isCachedVtt(dependencies, index, resolver, candidate.id)) continue;

			targets.push({ candidate, mediaFilePath });
		}

		// Resume after the last scanned candidate, never after the whole page:
		// the rest of a page cut short by the extraction limit is unscanned.
		// An aborted pass throws before this line, so it keeps its old point.
		throwIfAborted(signal);
		if (!scanned) break;
		cursor.position = { mediaFileId: scanned.mediaFileId, streamIndex: scanned.streamIndex, id: scanned.id };

		if (page.length < CANDIDATE_LIMIT) {
			// The walk reached the end: start over next pass, so nothing is
			// skipped forever by an eviction or a failed extraction.
			cursor.position = undefined;
			break;
		}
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
	const index = await dependencies.scanCachedVtt();
	if (index.bytes >= VTT_BUDGET_BYTES) return { extracted: 0, skipped: CANDIDATE_LIMIT };

	const { targets, fetched } = await collectTargets(dependencies, index, signal);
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
