import { ffProbeService } from "@/integrations/ffprobe/ffprobe.service";
import { selectDefaultOrFirstStream } from "@/modules/streaming/utils/stream-selection.utils";
import { resolveConfinedLibraryFilePath } from "@/services/libraries/libraries.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { fileVersionSignature } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";

const logger = createLogger("AudioStartOffset");

/** Codecs whose fMP4 init segment needs the track's first packet (see `playback-decision.resolver.ts`). */
const FIRST_PACKET_AUDIO_CODECS: ReadonlySet<string> = new Set(["ac3", "eac3"]);

const AUDIO_START_OFFSET_CACHE_MAX_SIZE = 512;

export interface AudioStartOffsetCacheOptions {
	readonly maxSize?: number;
}

/**
 * The first-packet offsets of one file version; injectable so a test can bound
 * it without depending on the production size. Entries never expire: the
 * version signature in the key busts a replaced file, and LRU bounds the rest.
 */
export function createAudioStartOffsetCache(options: AudioStartOffsetCacheOptions = {}): MemoryCache<Map<number, number>> {
	return new MemoryCache<Map<number, number>>({
		ttlMs: -1,
		maxSize: options.maxSize ?? AUDIO_START_OFFSET_CACHE_MAX_SIZE,
		name: "audio-start-offset",
	});
}

const audioStartOffsetCache = createAudioStartOffsetCache();

export function needsAudioStartOffset(codecNames: readonly string[]): boolean {
	return codecNames.some((codec) => FIRST_PACKET_AUDIO_CODECS.has(codec.toLowerCase()));
}

/**
 * Presentation time of a stream's first packet. Container `start_time` is not
 * used: Matroska reports 0 for a track whose first packet arrives seconds later.
 */
async function firstPacketTime(
	filePath: string,
	streamIndex: number,
	signal: AbortSignal | undefined,
	signature: string,
): Promise<number | undefined> {
	const packets = await ffProbeService
		.create()
		.addArg("-select_streams", `${streamIndex}`)
		.addArg("-read_intervals", "%+#1")
		.addArg("-show_entries", "packet=pts_time")
		.executePackets(filePath, signal, signature);
	const time = Number.parseFloat(packets[0]?.pts_time ?? "");

	return Number.isNaN(time) ? undefined : time;
}

/**
 * Seconds each audio track's first packet trails the video's, by stream index.
 * A track whose start cannot be read is left out: the decision treats it as unknown.
 * First-packet times are immutable for one file version, so a successful probe
 * is cached by path, version signature and stream indexes; a failed probe is
 * not cached and the next resolve retries it. Probes are bounded by ffprobe's
 * own timeout; a failed probe is not fatal.
 */
export async function probeAudioStartOffsets(
	filePath: string,
	videoStreamIndex: number,
	audioStreamIndexes: readonly number[],
	signal?: AbortSignal,
): Promise<Map<number, number>> {
	try {
		const signature = await fileVersionSignature(filePath);
		const cacheKey = `${filePath}:${signature}:${videoStreamIndex}:${audioStreamIndexes.join(",")}`;
		const offsets = await audioStartOffsetCache.getOrSet(cacheKey, async () => {
			const probed = new Map<number, number>();
			const [videoStart, ...audioStarts] = await Promise.all(
				[videoStreamIndex, ...audioStreamIndexes].map((index) => firstPacketTime(filePath, index, signal, signature)),
			);
			if (videoStart === undefined) return probed;

			for (const [position, index] of audioStreamIndexes.entries()) {
				const audioStart = audioStarts[position];
				if (audioStart !== undefined) probed.set(index, Math.max(0, audioStart - videoStart));
			}

			return probed;
		});

		// Callers get their own map, as before: mutating a returned map must
		// not rewrite the cached offsets for the next resolve.
		return new Map(offsets);
	} catch (error) {
		if (signal?.aborted) throw error;

		logger.warn("Audio start probe failed; AC3-family audio will be re-encoded", { filePath, error });
	}

	return new Map();
}

/** Adds each AC3-family track's start offset, which decides whether it can be remuxed; other files are not probed. */
export async function withAudioStartOffsets<T extends { index: number; codecName: string }>(
	file: { filePath: string; videoStreams: ReadonlyArray<{ index: number; isDefault: boolean }> },
	audioStreams: readonly T[],
): Promise<Array<T & { startOffsetSeconds?: number }>> {
	const needy = audioStreams.filter((stream) => needsAudioStartOffset([stream.codecName]));
	const video = selectDefaultOrFirstStream(file.videoStreams);
	if (needy.length === 0 || !video) return [...audioStreams];

	const confinedFilePath = await resolveConfinedLibraryFilePath(file.filePath);
	if (confinedFilePath === undefined) return [...audioStreams];

	const offsets = await probeAudioStartOffsets(
		confinedFilePath,
		video.index,
		needy.map((stream) => stream.index),
	);

	return audioStreams.map((stream) => {
		const offset = offsets.get(stream.index);

		return offset === undefined ? stream : { ...stream, startOffsetSeconds: offset };
	});
}
