import { basename } from "node:path";

import type { MediaIdentity } from "@reelvault/sdk/common";
import type { ExternalIdentifiers } from "@reelvault/sdk/plugin";

import { readSidecarMetadataHint, type SidecarMetadataHint } from "@/modules/metadata-sidecars/files/local-sidecar.reader";
import { recognizeWithPluginHooks } from "@/modules/recognition/recognition.service";
import type { RecognitionResult } from "@/modules/recognition/recognition.types";
import { episodeRangeTargets, extractPathProviderIds } from "@/modules/recognition/utils/recognition.utils";
import { type ChapterMarkerDraft, mapChaptersToMarkers } from "@/modules/scanner/probe/chapters-to-markers.utils";
import { type ChapterRowDraft, mapChaptersToRows } from "@/modules/scanner/probe/chapters-to-rows.utils";
import { mapMediaFileData } from "@/modules/scanner/probe/media-probe.mapper";
import { videoParser } from "@/modules/scanner/probe/video-parser.service";
import type {
	AdditionalEpisodeTarget,
	LibraryType,
	ProcessedMediaFile,
	ProcessedMediaFileWithMarkers,
	SkippedMediaFile,
} from "@/modules/scanner/scanner.types";
import { resolveLocalVideoTitle } from "@/modules/scanner/utils/local-video-title.utils";
import type { LibraryPathPolicies } from "@/repositories/libraries/reads.reader";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { loadPathPolicyEntries } from "@/services/policies/library-policy.service";
import { CancellationError, throwIfAborted } from "@/utils/async/cancellation.utils";
import { createInFlightCache } from "@/utils/cache/memory.cache";
import { DomainError, toDomainError } from "@/utils/errors/domain.errors";
import { getFileStats } from "@/utils/filesystem/file.utils";
import { normalizePath } from "@/utils/filesystem/path.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import type { TaskSchedulingOptions } from "@/utils/safe-execute/task-context.types";
import { isNotNullish } from "@/utils/types/type.utils";

import { ensureLocalVideoMetadata } from "./local-video-metadata.service";

interface ProbeAndMapResult {
	tech: Awaited<ReturnType<typeof videoParser.probe>>;
	stats: Awaited<ReturnType<typeof getFileStats>>;
	mediaFileData: ReturnType<typeof mapMediaFileData> | null;
	markers?: ChapterMarkerDraft[] | undefined;
	chapters?: ChapterRowDraft[] | undefined;
}

export interface ProcessRunOptions {
	signal?: AbortSignal | undefined;
	scheduling?: TaskSchedulingOptions | undefined;
	libraryId?: string | undefined;
	/** Library roots tell a file in a folder from one lying directly in a library. */
	libraryPaths?: readonly string[] | undefined;
	/**
	 * Library-path policy entries the caller loaded once for the batch, threaded
	 * into recognition and the NFO lookup so neither pays a per-file policy
	 * query. A batch snapshot: an admin policy change mid-scan applies to the
	 * next scan. Omit and recognition/NFO each load the entries per file.
	 * Caveat: threaded entries are this library's paths only (the ingest worker
	 * maps its loaded library), so with roots nested across libraries the
	 * longest-match pick sees this library alone instead of every active
	 * library — the same divergence the NFO lookup already accepted when its
	 * entries were threaded.
	 */
	pathPolicyEntries?: readonly LibraryPathPolicies[] | undefined;
}

/** Identity the scanner needs from a metadata match. */
export interface MetadataMatch {
	metadataId: string;
	movieId: string | null;
	episodeId: string | null;
}

const processingTokens = new WeakMap<object, number>();
let nextProcessingToken = 1;

function processingToken(value: object | undefined): string {
	if (value === undefined) return "-";

	let token = processingTokens.get(value);
	if (token === undefined) {
		token = nextProcessingToken;
		nextProcessingToken += 1;
		processingTokens.set(value, token);
	}

	return `#${token}`;
}

/**
 * In-flight dedupe key. The array options contribute identity tokens, not
 * contents: production threads one cached entries/paths array per library
 * (see the ingest worker), so concurrent calls for one file share a run
 * exactly as the old JSON key did. Distinct-but-equal arrays no longer
 * dedupe against each other.
 */
export function mediaFileProcessKey(
	libraryType: LibraryType,
	filePath: string,
	skipExistingLookup: boolean,
	options: ProcessRunOptions,
): string {
	const scalars = JSON.stringify([filePath, libraryType, skipExistingLookup, options.libraryId ?? null]);

	return `${scalars}\u0000p${processingToken(options.libraryPaths)}\u0000e${processingToken(options.pathPolicyEntries)}`;
}

export interface MetadataCheckInput {
	type: "movie" | "tv_show";
	parsed: MediaIdentity;
	sidecar?: SidecarMetadataHint | undefined;
	signal?: AbortSignal | undefined;
	scheduling?: TaskSchedulingOptions | undefined;
	libraryId?: string | undefined;
}

/**
 * Matches a recognised file against metadata providers. The service layer
 * implements it and the worker injects it, so the scanner keeps no dependency on it.
 */
export interface MetadataMatcher {
	checkMetadata(input: MetadataCheckInput): Promise<MetadataMatch | undefined>;
}

class MediaFileProcessor {
	readonly serviceName = "MediaFileProcessor";
	readonly logger = createLogger("MediaFileProcessor");

	private readonly metadataMatcher: MetadataMatcher;
	private readonly processingFiles = createInFlightCache<ProcessedMediaFileWithMarkers | SkippedMediaFile | null>();

	constructor(metadataMatcher: MetadataMatcher) {
		this.metadataMatcher = metadataMatcher;
	}

	/**
	 * Sidecar-first: NFO documents next to the video carry a trustworthy
	 * identity. Failure degrades to filename-parsed identity, never aborts.
	 */
	private async readSidecarHint(
		filePath: string,
		libraryType: "movie" | "tv_show",
		pathPolicyEntries: readonly LibraryPathPolicies[] | undefined,
	): Promise<SidecarMetadataHint | undefined> {
		// A name is set on purpose, so the ids it names win over the NFO's.
		const sidecar = await this.readNfoHint(filePath, libraryType, pathPolicyEntries);

		return withPathIdentifiers(sidecar, extractPathProviderIds(titlePathParts(filePath, libraryType)));
	}

	private async readNfoHint(
		filePath: string,
		libraryType: "movie" | "tv_show",
		pathPolicyEntries: readonly LibraryPathPolicies[] | undefined,
	): Promise<SidecarMetadataHint | undefined> {
		try {
			const entries = pathPolicyEntries ?? (await loadPathPolicyEntries());

			return await readSidecarMetadataHint(filePath, libraryType, { pathPolicyEntries: entries });
		} catch (error) {
			this.logger.warn("Failed to read local sidecar identity — falling back to filename parsing", { filePath, error });
		}

		return undefined;
	}

	async process(
		libraryType: LibraryType,
		filePath: string,
		skipExistingLookup = false,
		options: ProcessRunOptions = {},
	): Promise<ProcessedMediaFileWithMarkers | SkippedMediaFile | null> {
		// The flags change the result, so a call only shares a run started with the same ones.
		const key = mediaFileProcessKey(libraryType, filePath, skipExistingLookup, options);

		return await this.processingFiles.getOrRun(key, () => this.processOnce(libraryType, filePath, skipExistingLookup, options));
	}

	/**
	 * Probe and file stats run concurrently for both single- and multi-episode
	 * files; failures degrade to `null` fields (probe failures are warned),
	 * never abort.
	 */
	private async probeAndMap(filePath: string, fileName: string, signal?: AbortSignal): Promise<ProbeAndMapResult> {
		const [technicalData, fileStats] = await Promise.allSettled([videoParser.probe(filePath, signal), getFileStats(filePath)]);

		if (technicalData.status === "rejected") {
			this.logger.warn("Failed to probe video", { filePath, error: technicalData.reason });
		}

		const tech = technicalData.status === "fulfilled" ? technicalData.value : null;
		const stats = fileStats.status === "fulfilled" ? fileStats.value : null;
		const mediaFileData = tech ? mapMediaFileData(fileName, tech) : null;

		return {
			tech,
			stats,
			mediaFileData,
			...(tech ? { markers: mapChaptersToMarkers(tech.chapters ?? []) } : {}),
			...(tech ? { chapters: mapChaptersToRows(tech.chapters ?? []) } : {}),
		};
	}

	/**
	 * Probes the file and applies the "never import without technical data" guard
	 * shared by the single- and multi-episode paths. A failed probe, a vanished
	 * file, no usable video stream or no duration returns undefined; importing
	 * it would leave a row the scanner never revisits (size/mtime would match
	 * next time), and a file without video can never start a playback session.
	 */
	private async probeOrSkip(filePath: string, fileName: string, signal?: AbortSignal): Promise<ProbeAndMapResult | undefined> {
		const probe = await this.probeAndMap(filePath, fileName, signal);
		throwIfAborted(signal);

		const { mediaFileData } = probe;
		if (probe.tech && probe.stats && mediaFileData && mediaFileData.videoStreams.length > 0 && isNotNullish(mediaFileData.duration))
			return probe;

		this.logger.warn("Failed to probe video — recording a scan finding and retrying on the next scan", { filePath });

		return undefined;
	}

	/** Local videos skip recognition, NFO hints and providers: the file or folder name is the title. */
	private async processLocalVideo(
		filePath: string,
		fileName: string,
		signal: AbortSignal | undefined,
		libraryPaths: readonly string[] | undefined,
	): Promise<ProcessedMediaFileWithMarkers | SkippedMediaFile> {
		const probe = await this.probeOrSkip(filePath, fileName, signal);
		if (!probe) return { skipReason: "probe_failed", fileName };

		const title = resolveLocalVideoTitle(filePath, libraryPaths);
		const meta = await ensureLocalVideoMetadata(title);

		return this.buildProcessedMediaFile({ ...meta, filePath, fileName, probe });
	}

	/** Shared shape of a processed file — identity fields plus the probed technical data. */
	private buildProcessedMediaFile(params: {
		metadataId: string;
		movieId: string | null;
		episodeId: string | null;
		filePath: string;
		fileName: string;
		probe: ProbeAndMapResult;
		additionalTargets?: AdditionalEpisodeTarget[] | undefined;
	}): ProcessedMediaFileWithMarkers {
		const { metadataId, movieId, episodeId, filePath, fileName, probe, additionalTargets } = params;

		return {
			metadataId,
			movieId,
			episodeId,
			filePath,
			fileName,
			...(probe.mediaFileData ?? createEmptyMediaFileData()),
			...(probe.markers ? { automaticMarkers: probe.markers } : {}),
			...(probe.chapters ? { chapters: probe.chapters } : {}),
			isEnabled: true,
			size: probe.stats?.size ?? probe.mediaFileData?.size ?? null,
			sourceMtimeMs: probe.stats ? Math.floor(probe.stats.mtimeMs) : null,
			...(additionalTargets && additionalTargets.length > 0 ? { additionalTargets } : {}),
		};
	}

	private async processOnce(
		libraryType: LibraryType,
		filePath: string,
		skipExistingLookup: boolean,
		options: ProcessRunOptions,
	): Promise<ProcessedMediaFileWithMarkers | SkippedMediaFile | null> {
		const { signal, scheduling } = options;
		try {
			throwIfAborted(signal);
			if (!filePath) {
				throw new DomainError("validation", "filePath is required", { code: "media_file.path_required" });
			}

			if (!skipExistingLookup) {
				const existingMediaFile = await mediaRepository.findIdByFilePath(filePath);
				if (existingMediaFile) return null;
			}

			const fileName = basename(filePath);
			if (libraryType === "local_video") {
				return await this.processLocalVideo(filePath, fileName, signal, options.libraryPaths);
			}

			const recognition = await recognizeWithPluginHooks(filePath, options.pathPolicyEntries);
			throwIfAborted(signal);
			if (!recognition) {
				this.logger.warn("Unknown file structure", { fileName });

				return { skipReason: "recognition_failed", fileName };
			}

			if (recognition.type !== libraryType) {
				this.logger.warn("File type mismatch", {
					filePath,
					expected: libraryType,
					actual: recognition.type,
				});

				return { skipReason: "type_mismatch", fileName };
			}

			const episodeTargets = episodeRangeTargets(recognition.identity);
			if (episodeTargets !== undefined)
				return await this.processMultiEpisodeFile({
					filePath,
					fileName,
					recognition,
					episodeTargets,
					signal,
					scheduling,
					libraryId: options.libraryId,
					pathPolicyEntries: options.pathPolicyEntries,
				});

			// Start the probe beside the sidecar read so a large NFO parse does not
			// serialize ahead of it; the metadata check still waits for the sidecar.
			// The probe settlement is captured up front so it is collected even
			// when the sidecar read fails below.
			const probeSettledPromise = Promise.allSettled([this.probeOrSkip(filePath, fileName, signal)]);

			let sidecar: SidecarMetadataHint | undefined;
			try {
				sidecar = await this.readSidecarHint(filePath, recognition.type, options.pathPolicyEntries);
			} catch (error) {
				await probeSettledPromise;
				throw error;
			}

			const [[probeResult], [metadataResult]] = await Promise.all([
				probeSettledPromise,
				Promise.allSettled([
					this.metadataMatcher.checkMetadata({
						type: recognition.type,
						parsed: recognition.identity,
						sidecar,
						signal,
						scheduling,
						libraryId: options.libraryId,
					}),
				]),
			]);
			throwIfAborted(signal);

			if (probeResult.status === "rejected") throw probeResult.reason;

			const probe = probeResult.value;
			if (!probe) return { skipReason: "probe_failed", fileName };

			if (metadataResult.status === "rejected") {
				this.logger.warn("Failed to check metadata", { filePath, error: metadataResult.reason });
			}

			const meta = metadataResult.status === "fulfilled" ? metadataResult.value : null;
			if (!meta?.metadataId) return { skipReason: "no_metadata_match", fileName };

			return this.buildProcessedMediaFile({
				metadataId: meta.metadataId,
				movieId: meta.movieId ?? null,
				episodeId: meta.episodeId ?? null,
				filePath,
				fileName,
				probe,
			});
		} catch (error) {
			// Cancellation happens whenever a newer scan supersedes the running one —
			// expected, not a failure.
			if (error instanceof CancellationError) {
				this.logger.warn("Process file cancelled", { filePath });
				throw error;
			}

			this.logger.error("Process file failed", error, { filePath });
			throw toDomainError(error, `Media file processing failed: ${filePath}`, "media.processing_failed");
		}
	}

	/**
	 * A file covering several episodes (S01E01-E02) resolves metadata for every
	 * covered episode — sequentially, since the first call creates the show and
	 * season rows the rest reuse. Probe and file stats run once for the whole
	 * file; only the identity differs per episode.
	 */
	private async processMultiEpisodeFile({
		filePath,
		fileName,
		recognition,
		episodeTargets,
		signal,
		scheduling,
		libraryId,
		pathPolicyEntries,
	}: {
		filePath: string;
		fileName: string;
		recognition: RecognitionResult;
		episodeTargets: number[];
		signal?: AbortSignal | undefined;
		scheduling?: TaskSchedulingOptions | undefined;
		libraryId?: string | undefined;
		pathPolicyEntries?: readonly LibraryPathPolicies[] | undefined;
	}): Promise<ProcessedMediaFileWithMarkers | SkippedMediaFile | null> {
		const [sidecar, probe] = await Promise.all([
			this.readSidecarHint(filePath, recognition.type, pathPolicyEntries),
			this.probeOrSkip(filePath, fileName, signal),
		]);
		if (!probe) return { skipReason: "probe_failed", fileName };

		const targets: AdditionalEpisodeTarget[] = [];
		for (const episode of episodeTargets) {
			throwIfAborted(signal);
			try {
				const meta = await this.metadataMatcher.checkMetadata({
					type: recognition.type,
					parsed: { ...recognition.identity, episode, episodeEnd: undefined },
					sidecar,
					signal,
					scheduling,
					libraryId,
				});
				if (meta?.episodeId) {
					targets.push({ metadataId: meta.metadataId, movieId: meta.movieId ?? null, episodeId: meta.episodeId });
				}
			} catch (error) {
				// One failed episode must not sink the others — the row count stays
				// below the file's span, so the next scan re-ingests and retries it.
				this.logger.warn("Multi-episode metadata resolution failed", { filePath, episode, error: String(error) });
			}
		}

		const first = targets[0];
		if (!first) return { skipReason: "no_metadata_match", fileName };

		return this.buildProcessedMediaFile({
			metadataId: first.metadataId,
			movieId: first.movieId,
			episodeId: first.episodeId,
			filePath,
			fileName,
			probe,
			additionalTargets: targets.slice(1),
		});
	}
}

type EmptyMediaFileData = Omit<
	ProcessedMediaFile,
	"metadataId" | "movieId" | "episodeId" | "filePath" | "fileName" | "isEnabled" | "size" | "sourceMtimeMs"
>;

/** The folders and file name that name the title: the file and its folder for a movie, the show folder too for an episode. */
function titlePathParts(filePath: string, libraryType: "movie" | "tv_show"): readonly string[] {
	const parts = normalizePath(filePath).split("/").filter(Boolean);

	return parts.slice(libraryType === "movie" ? -2 : -3);
}

/** Adds the ids named in the path to the NFO hint, so both the local lookup and the provider lookup see them. */
function withPathIdentifiers(
	sidecar: SidecarMetadataHint | undefined,
	pathIdentifiers: ExternalIdentifiers,
): SidecarMetadataHint | undefined {
	if (Object.keys(pathIdentifiers).length === 0) return sidecar;

	return { ...sidecar, identifiers: { ...sidecar?.identifiers, ...pathIdentifiers } };
}

function createEmptyMediaFileData(): EmptyMediaFileData {
	return {
		formatName: null,
		duration: null,
		bitRate: null,
		videoStreams: [],
		audioStreams: [],
		subtitles: [],
		source: null,
		edition: null,
		qualityTag: null,
	};
}

export function createMediaFileProcessor(metadataMatcher: MetadataMatcher): MediaFileProcessor {
	return new MediaFileProcessor(metadataMatcher);
}
