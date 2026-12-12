import { ffProbeService } from "@/integrations/ffprobe/ffprobe.service";
import { createLogger } from "@/utils/logging/logger.utils";

const logger = createLogger("AudioStartOffset");

/** Codecs whose fMP4 init segment needs the track's first packet (see `playback-decision.resolver.ts`). */
const FIRST_PACKET_AUDIO_CODECS: ReadonlySet<string> = new Set(["ac3", "eac3"]);

export function needsAudioStartOffset(codecNames: readonly string[]): boolean {
	return codecNames.some((codec) => FIRST_PACKET_AUDIO_CODECS.has(codec.toLowerCase()));
}

/**
 * Presentation time of a stream's first packet. Container `start_time` is not
 * used: Matroska reports 0 for a track whose first packet arrives seconds later.
 */
async function firstPacketTime(filePath: string, streamIndex: number, signal?: AbortSignal): Promise<number | undefined> {
	const packets = await ffProbeService
		.create()
		.addArg("-select_streams", `${streamIndex}`)
		.addArg("-read_intervals", "%+#1")
		.addArg("-show_entries", "packet=pts_time")
		.executePackets(filePath, signal);
	const time = Number.parseFloat(packets[0]?.pts_time ?? "");

	return Number.isNaN(time) ? undefined : time;
}

/**
 * Seconds each audio track's first packet trails the video's, by stream index.
 * A track whose start cannot be read is left out: the decision treats it as unknown.
 * Probes are cached and bounded by ffprobe's own timeout; a failed probe is not fatal.
 */
export async function probeAudioStartOffsets(
	filePath: string,
	videoStreamIndex: number,
	audioStreamIndexes: readonly number[],
	signal?: AbortSignal,
): Promise<Map<number, number>> {
	const offsets = new Map<number, number>();
	try {
		const [videoStart, ...audioStarts] = await Promise.all(
			[videoStreamIndex, ...audioStreamIndexes].map((index) => firstPacketTime(filePath, index, signal)),
		);
		if (videoStart === undefined) return offsets;

		for (const [position, index] of audioStreamIndexes.entries()) {
			const audioStart = audioStarts[position];
			if (audioStart !== undefined) offsets.set(index, Math.max(0, audioStart - videoStart));
		}
	} catch (error) {
		if (signal?.aborted) throw error;

		logger.warn("Audio start probe failed; AC3-family audio will be re-encoded", { filePath, error });
	}

	return offsets;
}
