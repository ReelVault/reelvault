import type { FFProbeResult, FFProbeStream, FfprobeAudioStream, SubtitleStream, VideoStream } from "@/integrations/ffprobe/ffprobe.types";
import { selectDefaultOrFirstStream } from "@/modules/streaming/utils/stream-selection.utils";
import type {
	MediaFileSubtitleWrite,
	MediaFileVideoStreamWrite,
	TechnicalMediaFileData,
} from "@/repositories/media/media-files/shared.utils";
import { escapeRegex } from "@/utils/http/http.utils";
import {
	EDITION_TAGS,
	normalizeForMatching,
	RESOLUTION_BUCKETS,
	type ReleaseTagDefinition,
	SOURCE_TAGS,
} from "@/utils/release/release-tags.constants";

type MediaFileTechnicalData = Pick<TechnicalMediaFileData, "formatName" | "duration" | "bitRate"> & {
	size: number | null;
	videoStreams: TechnicalMediaFileData["videoStreams"];
	audioStreams: TechnicalMediaFileData["audioStreams"];
	subtitles: MediaFileSubtitleWrite[];
};
type MediaFileTagData = Pick<TechnicalMediaFileData, "source" | "edition" | "qualityTag">;

interface CompiledFileTagDefinition {
	value: string;
	pattern: RegExp;
}

const normalizedSourceDefinitions = normalizeDefinitions(SOURCE_TAGS);
const normalizedEditionDefinitions = normalizeDefinitions(EDITION_TAGS);

function resolveQualityTag(width: number | undefined): string | null {
	if (!width) return null;

	return RESOLUTION_BUCKETS.find((bucket) => width >= bucket.minWidth)?.label ?? null;
}

function isSubtitleStream(stream: FFProbeStream): stream is SubtitleStream {
	return stream.codec_type === "subtitle";
}

export function mapMediaFileData(fileName: string, probe: FFProbeResult): MediaFileTechnicalData & MediaFileTagData {
	const technicalData = mapMediaProbe(probe);
	const normalizedFileName = normalizeForMatching(fileName);
	const editions = normalizedEditionDefinitions
		.filter((definition) => definition.pattern.test(normalizedFileName))
		.map((definition) => definition.value);
	const videoStream = selectDefaultOrFirstStream(technicalData.videoStreams);

	return {
		...technicalData,
		source: findFirstDefinition(normalizedFileName, normalizedSourceDefinitions),
		edition: editions.length > 0 ? editions.join(", ") : null,
		qualityTag: resolveQualityTag(videoStream?.width),
	};
}

export function mapMediaProbe(tech: FFProbeResult): MediaFileTechnicalData {
	const videoStreams: MediaFileTechnicalData["videoStreams"] = [];
	const audioStreams: MediaFileTechnicalData["audioStreams"] = [];
	const subtitles: MediaFileTechnicalData["subtitles"] = [];

	for (const stream of tech.streams) {
		if (isUsableVideoStream(stream)) videoStreams.push(mapVideoStream(stream));
		else if (isUsableAudioStream(stream)) audioStreams.push(mapAudioStream(stream));
		else if (isSubtitleStream(stream)) subtitles.push(mapSubtitleStream(stream));
	}

	return {
		formatName: tech.format.format_name ?? "",
		duration: parseOptionalInteger(tech.format.duration),
		size: parseOptionalInteger(tech.format.size),
		bitRate: parseOptionalInteger(tech.format.bit_rate),
		videoStreams,
		audioStreams,
		subtitles,
	};
}

/** One audio stream row, including the fields shared with video. */
function mapAudioStream(stream: FfprobeAudioStream): MediaFileTechnicalData["audioStreams"][number] {
	return {
		index: stream.index,
		codecName: stream.codec_name,
		channels: stream.channels,
		channelLayout: stream.channel_layout ?? null,
		sampleRate: parseOptionalInteger(stream.sample_rate),
		...mapSharedStreamFields(stream),
		isCommentary: stream.disposition?.comment === 1,
		isVisualImpaired: hasProbeFlag(stream.disposition?.visual_impaired, stream.tags?.visual_impaired),
	};
}

function mapSubtitleStream(stream: SubtitleStream): MediaFileSubtitleWrite {
	return {
		language: stream.tags?.language ?? "und",
		label: stream.tags?.title ?? null,
		format: stream.codec_name,
		streamIndex: stream.index,
		isDefault: stream.disposition?.default === 1,
		isForced: stream.disposition?.forced === 1,
		isHearingImpaired: stream.disposition?.hearing_impaired === 1,
		machineTranslated: hasProbeFlag(stream.disposition?.machine_translated, stream.tags?.machine_translated),
		foreignPartsOnly: hasProbeFlag(stream.disposition?.foreign_parts_only, stream.tags?.foreign_parts_only),
		fps: parseFrameRate(stream.avg_frame_rate ?? stream.r_frame_rate),
	};
}

/** The technical fields of one playable video stream, including the probed luma range. */
function mapVideoStream(stream: VideoStream): MediaFileVideoStreamWrite {
	const doviRecord = stream.side_data_list?.find((sideData) => sideData.side_data_type === "DOVI configuration record");

	return {
		index: stream.index,
		codecName: stream.codec_name,
		profile: stream.profile ?? null,
		height: stream.height,
		width: stream.width,
		pixelFormat: stream.pix_fmt ?? null,
		colorRange: stream.color_range ?? null,
		colorTransfer: stream.color_transfer ?? null,
		colorPrimaries: stream.color_primaries ?? null,
		colorSpace: stream.color_space ?? null,
		doviProfile: doviRecord?.dv_profile ?? null,
		frameRate: stream.avg_frame_rate ?? null,
		...mapSharedStreamFields(stream),
	};
}

/** Stream fields whose mapping is identical for video and audio rows. */
function mapSharedStreamFields(stream: VideoStream | FfprobeAudioStream) {
	return {
		bitRate: parseOptionalInteger(stream.bit_rate),
		codecLongName: stream.codec_long_name ?? null,
		language: stream.tags?.language ?? null,
		title: stream.tags?.title ?? null,
		isDefault: stream.disposition?.default === 1,
		isForced: stream.disposition?.forced === 1,
	};
}

function isUsableVideoStream(stream: FFProbeStream): stream is Extract<FFProbeStream, { codec_type: "video" }> {
	if (stream.codec_type !== "video") return false;

	// MKV cover art / attached pictures are not playable streams.
	if (stream.disposition?.attached_pic === 1) return false;

	// Rows without real dimensions violate the table's CHECK constraint (width/height > 0).
	return stream.width > 0 && stream.height > 0;
}

function isUsableAudioStream(stream: FFProbeStream): stream is Extract<FFProbeStream, { codec_type: "audio" }> {
	if (stream.codec_type !== "audio") return false;

	// Rows without channels violate the table's CHECK constraint (channels > 0).
	return stream.channels > 0;
}

function parseOptionalInteger(value: string | undefined): number | null {
	const parsed = Number.parseInt(value ?? "", 10);

	// A missing or negative value is unknown, not a measurement: the numeric
	// columns accept null or a non-negative number, never a sentinel.
	return Number.isNaN(parsed) || parsed < 0 ? null : parsed;
}

/** A flag can arrive as a numeric ffprobe disposition or as a boolean stream tag. */
function hasProbeFlag(disposition: number | undefined, tag: string | undefined): boolean {
	return disposition === 1 || tag === "1" || tag?.toLowerCase() === "true";
}

/** ffprobe reports frame rates as either a plain number or a rational like `24000/1001`. */
function parseFrameRate(value: string | undefined): number | null {
	if (!value) return null;

	const parts = value.split("/");
	if (parts.length > 2) return null;

	const numerator = Number(parts[0]);
	const denominator = parts[1] === undefined ? 1 : Number(parts[1]);
	if (!(Number.isFinite(numerator) && Number.isFinite(denominator)) || denominator === 0) return null;

	const fps = numerator / denominator;

	return fps > 0 ? fps : null;
}

function findFirstDefinition(fileName: string, definitions: readonly CompiledFileTagDefinition[]): string | null {
	return definitions.find((definition) => definition.pattern.test(fileName))?.value ?? null;
}

function buildAliasPattern(aliases: readonly string[]): RegExp {
	const escaped = aliases.map((item) => escapeRegex(item));

	return new RegExp(`(?:^|\\s)(?:${escaped.join("|")})(?:\\s|$)`);
}

function normalizeDefinitions(definitions: readonly ReleaseTagDefinition[]): CompiledFileTagDefinition[] {
	return definitions.map((definition) => ({
		value: definition.value,
		pattern: buildAliasPattern(definition.aliases.map(normalizeForMatching)),
	}));
}
