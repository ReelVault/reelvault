import type { ClientCapabilities, PlaybackDecision, PlaybackReasonPart } from "@reelvault/sdk/common";

import { bootConfig } from "@/config/server/boot.config";
import { serverConfig } from "@/config/server/server.config";
import { type AudioFilterPlan, resolveAudioFilterPlan } from "@/integrations/ffmpeg/args/ffmpeg.transcode-args";
import type { MediaFileInfo } from "@/modules/streaming/streaming.types";
import { isNullish } from "@/utils/types/type.utils";

import { AUDIO_CODEC_MAP, HDR_TRANSFER_ALLOWLIST, normalizeCodec, VIDEO_CODEC_MAP } from "./codec-maps.constants";
import type { NetworkQualityProfile, QualityProfile } from "./quality-profile.resolver";

const TEN_BIT_PIXEL_FORMAT_REGEX = /(?:10)(?:le|be)$|p010/i;
const TWELVE_BIT_PIXEL_FORMAT_REGEX = /(?:12)(?:le|be)$|p016/i;
const HIGH_TEN_H264_PROFILE_REGEX = /high\s*10/i;

/**
 * Audio codecs whose fMP4 sample entry (`dac3`/`dec3`) is written from the first
 * packet the muxer sees. The HLS muxer writes the init segment at the first segment
 * boundary, so these copy only when the track has started by then; a track starting
 * later (or of unknown start) is re-encoded to AAC instead.
 */
/** The MP4 muxer has no tag for these, so no client claim can make them copyable into fMP4. */
const FMP4_UNCARRYABLE_VIDEO_CODECS: ReadonlySet<string> = new Set(["vp8", "theora", "wmv", "mjpeg"]);

const FMP4_FIRST_PACKET_AUDIO_CODECS: ReadonlySet<string> = new Set(["ac3", "eac3"]);

/** Browsers' MSE rejects AAC 7.1 (channel configuration 12); up to 5.1 is accepted everywhere. */
const MSE_MAX_AAC_COPY_CHANNELS = 6;

/** TrueHD in MP4 is experimental in ffmpeg (needs `-strict -2`) and no client plays it from fMP4: always re-encoded. */
const FMP4_UNCOPYABLE_AUDIO_CODECS: ReadonlySet<string> = new Set(["truehd"]);

/** Whether the audio can be remuxed into fMP4 HLS as-is, given when its first packet arrives. */
function canCopyAudioIntoFmp4(
	audioCodec: string,
	audioStartOffsetSeconds: number | null | undefined,
	audioChannels: number | null | undefined,
): boolean {
	if (audioCodec === "aac" && !isNullish(audioChannels) && audioChannels > MSE_MAX_AAC_COPY_CHANNELS) return false;
	if (FMP4_UNCOPYABLE_AUDIO_CODECS.has(audioCodec)) return false;
	if (!FMP4_FIRST_PACKET_AUDIO_CODECS.has(audioCodec)) return true;

	return !isNullish(audioStartOffsetSeconds) && audioStartOffsetSeconds < bootConfig.stream.hlsSegmentDurationSeconds;
}

export const HDR_STATUS_VALUES = ["toneMapped", "direct", "unsupportedDevice"] as const;
export type HdrStatus = (typeof HDR_STATUS_VALUES)[number];

export function isHdrStatus(value: unknown): value is HdrStatus {
	return typeof value === "string" && (HDR_STATUS_VALUES as readonly string[]).includes(value);
}

/**
 * `direct` — no HDR transformation (SDR source or untouched HDR passthrough).
 * `toneMapped` — the device can render HDR but asked for SDR, and a filter runs.
 * `unsupportedDevice` — the device has no HDR render path, so it receives SDR
 * (tone-mapped when a filter is available, explicitly uncorrected when not).
 */
function resolveHdrStatus(video: VideoVerdict, forceSdr: boolean, tonemap: boolean): HdrStatus {
	if (!video.isHdr || video.hdrPassthrough) return "direct";
	if (forceSdr && tonemap) return "toneMapped";

	return "unsupportedDevice";
}

function buildCodecSet(codecs: readonly string[]): Set<string> {
	return new Set(codecs.map((codec) => codec.toLowerCase()));
}

function resolveHdrLabel(doviProfile: number | null | undefined, hdrTransfer: string | null): string {
	if (!isNullish(doviProfile)) return `DV${doviProfile}`;

	return hdrTransfer === "arib-std-b67" ? "HLG" : "HDR10";
}

function resolvePassthroughTransfer(doviProfile: number | null | undefined, hdrTransfer: string | null): string | null {
	if (isNullish(doviProfile)) return hdrTransfer;

	return doviProfile === 8 ? "smpte2084" : null;
}

interface VideoVerdict {
	videoOk: boolean;
	isHdr: boolean;
	hdrTransfer: string | null;
	hdrLabel: string;
	hdrPassthrough: boolean;
	isHighTenH264: boolean;
	isTwelveBit: boolean;
	bitDepthUnsupported: boolean;
}

// Bit-depth gates. MSE capability probing is name-only ("h265") and 10-bit
// support is NOT implied by it: HEVC Main10 / VP9 profile 2 require a separate
// client probe ("<codec>-10bit"). AV1 is the exception — 10-bit belongs to its
// main profile (0), so every AV1-capable client decodes it. 12-bit has no
// browser MSE path at all.
//
// Browsers cannot render PQ/HLG inside an fMP4 HLS pipeline and DV RPU is
// lost on remux — HDR content transcodes and needs tone-mapping to SDR,
// UNLESS the client declares a render path for the source's transfer (see
// hdrPassthrough below), regardless of the h265-10bit capability.
//
// HDR passthrough — a client that probes as able to render the source's
// transfer gets the original stream remuxed untouched. DV profile 8
// qualifies through its HDR10-compatible base layer (smpte2084); profile 5's
// IPTPQc2 base is unviewable once remux strips the RPU, so it always
// transcodes no matter what the client reports.
function judgeVideo(file: MediaFileInfo, videoCodec: string | null, capabilities: ClientCapabilities, forceSdr: boolean): VideoVerdict {
	const videoCodecSet = buildCodecSet(capabilities.videoCodecs);
	const pixelFormat = file.videoPixelFormat ?? "";
	const isTwelveBit = TWELVE_BIT_PIXEL_FORMAT_REGEX.test(pixelFormat);
	const isTenBit = TEN_BIT_PIXEL_FORMAT_REGEX.test(pixelFormat);
	const reportsTenBit = videoCodec === "av1" || (videoCodec !== null && videoCodecSet.has(`${videoCodec}-10bit`));
	const tenBitUnsupported = isTenBit && !reportsTenBit;
	const bitDepthUnsupported = isTwelveBit || tenBitUnsupported;
	const isHighTenH264 = videoCodec === "h264" && HIGH_TEN_H264_PROFILE_REGEX.test(file.videoProfile ?? "");
	const lowerTransfer = file.videoColorTransfer?.toLowerCase();
	const hdrTransfer = lowerTransfer && HDR_TRANSFER_ALLOWLIST.has(lowerTransfer) ? lowerTransfer : null;
	const isHdr = hdrTransfer !== null || !isNullish(file.doviProfile);
	const hdrLabel = resolveHdrLabel(file.doviProfile, hdrTransfer);
	const clientHdrTransfers = new Set(capabilities.hdrTransfers ?? []);
	const passthroughTransfer = resolvePassthroughTransfer(file.doviProfile, hdrTransfer);
	// A per-session force-SDR request overrides even a probed HDR render path.
	const hdrPassthrough = isHdr && !forceSdr && passthroughTransfer !== null && clientHdrTransfers.has(passthroughTransfer);
	// An unknown codec on a file that does have a video stream is not copyable
	// blind: only a file with no video stream at all (audio-only) passes with none.
	let codecOk: boolean;
	if (videoCodec) {
		codecOk = videoCodecSet.has(videoCodec) && !FMP4_UNCARRYABLE_VIDEO_CODECS.has(videoCodec);
	} else {
		codecOk = file.hasVideoStream !== true;
	}
	// HDR passthrough already proves a 10-bit decoder (the render path), so it
	// exempts only the 10-bit gate — 12-bit has no MSE path at all.
	const videoOk = codecOk && !isTwelveBit && (!tenBitUnsupported || hdrPassthrough) && !isHighTenH264 && (!isHdr || hdrPassthrough);

	return { videoOk, isHdr, hdrTransfer, hdrLabel, hdrPassthrough, isHighTenH264, isTwelveBit, bitDepthUnsupported };
}

function bitDepthSuffix(video: VideoVerdict): " High10" | " 12-bit" | " 10-bit" | "" {
	if (video.isHighTenH264) return " High10";

	if (video.isTwelveBit) return " 12-bit";

	if (video.bitDepthUnsupported) return " 10-bit";

	return "";
}

function bitrateSuffix(
	videoBitrateKbps: number | undefined,
	bandwidthCappedReason: string | null,
	profileDowngrade: ProfileDowngrade | null,
): string {
	if (!videoBitrateKbps) return "";

	let capNote = "";
	if (profileDowngrade) capNote = ` [quality-profile=${profileDowngrade.profile} limit=${profileDowngrade.limitKbps}kbps]`;
	else if (bandwidthCappedReason) capNote = ` [${bandwidthCappedReason}]`;

	return ` (${videoBitrateKbps}kbps${capNote})`;
}

function videoTranscodeReason(
	video: VideoVerdict,
	displayVideoCodec: string,
	depth: string,
	bitrate: string,
	toneMapAvailable: boolean,
): string {
	if (!video.isHdr) return `video:${displayVideoCodec}${depth} → H.264${bitrate}`;

	const toneMapNote = toneMapAvailable ? "tone-mapped to SDR" : "no tone-mapping available";

	return `video:${displayVideoCodec} ${video.hdrLabel}${depth} → H.264${bitrate}, ${toneMapNote}`;
}

interface ProfileDowngrade {
	readonly profile: NetworkQualityProfile;
	readonly limitKbps: number;
}

interface VideoReasonInput {
	video: VideoVerdict;
	videoTranscode: boolean;
	videoCodec: string | null;
	depth: string;
	videoBitrateKbps: number | undefined;
	toneMapAvailable: boolean;
	profileDowngrade: ProfileDowngrade | null;
	bitrateLimitKbps: number | null;
}

function videoReasonPart({
	video,
	videoTranscode,
	videoCodec,
	depth,
	videoBitrateKbps,
	toneMapAvailable,
	profileDowngrade,
	bitrateLimitKbps,
}: VideoReasonInput): PlaybackReasonPart {
	if (!videoTranscode) return { code: "video.copy", params: { codec: videoCodec } };

	if (profileDowngrade) {
		return {
			code: "video.quality_profile_downgrade",
			params: {
				codec: videoCodec,
				bitrateKbps: videoBitrateKbps ?? null,
				profile: profileDowngrade.profile,
				limitKbps: profileDowngrade.limitKbps,
			},
		};
	}

	if (bitrateLimitKbps !== null) {
		return {
			code: "video.bitrate_limit",
			params: { codec: videoCodec, bitrateKbps: videoBitrateKbps ?? null, limitKbps: bitrateLimitKbps },
		};
	}

	if (video.isHdr) {
		return {
			code: "video.transcode_hdr",
			params: { codec: videoCodec, hdr: video.hdrLabel, bitrateKbps: videoBitrateKbps ?? null, toneMapped: toneMapAvailable },
		};
	}

	return { code: "video.transcode", params: { codec: videoCodec, bitDepth: depth.trim() || null, bitrateKbps: videoBitrateKbps ?? null } };
}

interface BitratePlan {
	effectiveBitrateKbps: number | undefined;
	bandwidthCappedReason: string | null;
	profileDowngrade: ProfileDowngrade | null;
	bitrateLimitKbps: number | null;
}

function planBitrate(
	clientRequestedBitrate: number | undefined,
	sourceBitrateKbps: number | undefined,
	serverPerStreamLimit: number,
	qualityProfile: QualityProfile | undefined,
): BitratePlan {
	const noCap: BitratePlan = {
		effectiveBitrateKbps: undefined,
		bandwidthCappedReason: null,
		profileDowngrade: null,
		bitrateLimitKbps: null,
	};
	const profileCap = qualityProfile?.bitrateKbps ?? 0;
	// The network profile owns the ceiling only when it is stricter than the
	// server limit — a looser profile must not raise the server's cap.
	const profileIsBinding = profileCap > 0 && (serverPerStreamLimit === 0 || profileCap < serverPerStreamLimit);
	const limit = profileIsBinding ? profileCap : serverPerStreamLimit;
	const downgrade = (): ProfileDowngrade | null =>
		profileIsBinding ? { profile: qualityProfile?.name ?? "wan", limitKbps: profileCap } : null;

	if (clientRequestedBitrate) {
		const effectiveBitrateKbps = limit > 0 ? Math.min(clientRequestedBitrate, limit) : clientRequestedBitrate;
		// The cap only matters when the source exceeds it — a 4 Mbps file under a
		// 5 Mbps limit remuxes untouched instead of re-encoding. `bitRate` is the
		// whole-container rate, so staying under it guarantees the video stream is.
		if (sourceBitrateKbps !== undefined && sourceBitrateKbps <= effectiveBitrateKbps) return noCap;

		let profileDowngrade = downgrade();
		if (profileDowngrade && profileCap >= clientRequestedBitrate) profileDowngrade = null;

		return { effectiveBitrateKbps, bandwidthCappedReason: null, profileDowngrade, bitrateLimitKbps: null };
	}

	if (limit > 0 && sourceBitrateKbps && sourceBitrateKbps > limit) {
		return {
			effectiveBitrateKbps: limit,
			bandwidthCappedReason: profileIsBinding
				? null
				: `source bitrate (${sourceBitrateKbps}kbps) exceeds server bandwidth limit (${serverPerStreamLimit}kbps)`,
			profileDowngrade: downgrade(),
			bitrateLimitKbps: profileIsBinding ? null : serverPerStreamLimit,
		};
	}

	return noCap;
}

export interface PlaybackDecisionOptions {
	/** False when no HDR→SDR tone-mapping filter is usable, so an HDR transcode cannot tone-map. */
	toneMapAvailable?: boolean;
	/** Per-session/device request to deliver SDR even when the client probes an HDR render path. */
	forceSdr?: boolean | undefined;
	/** Global ffmpeg stream index of the video track the decision was made for. */
	videoStreamIndex?: number | undefined;
	/** Network quality profile chosen for this request, including an unconfigured (0 kbps) one. */
	qualityProfile?: QualityProfile | undefined;
	/** Re-encode the video even when the source could be copied (a plugin asked for the transcode mode). */
	forceTranscode?: boolean | undefined;
}

/** Decision produced here, with the selected video track and network profile recorded for the ffmpeg stream map. */
export type StreamingDecision = PlaybackDecision & {
	readonly videoStreamIndex?: number | undefined;
	readonly qualityProfile?: NetworkQualityProfile | undefined;
	/** Mirrored in `reasons.video.params.hdrStatus` so the session response and diagnostics agree. */
	readonly hdrStatus: HdrStatus;
};

interface PlanInput {
	file: MediaFileInfo;
	audioStreamIndex: number | undefined;
	videoCodec: string | null;
	audioCodec: string | null;
	video: VideoVerdict;
}

interface TranscodeInput extends PlanInput {
	audioTranscode: boolean;
	videoBitrateKbps: number | undefined;
	bandwidthCappedReason: string | null;
	profileDowngrade: ProfileDowngrade | null;
	bitrateLimitKbps: number | null;
	toneMapAvailable: boolean;
	forceSdr: boolean;
	forceTranscode: boolean;
}

/** Puts the negotiated HDR outcome on the video reason so diagnostics can report it verbatim. */
function withHdrStatus(part: PlaybackReasonPart, hdrStatus: HdrStatus): PlaybackReasonPart {
	return { ...part, params: { ...part.params, hdrStatus } };
}

/** Snapshots the audio filters the ffmpeg arg builder will emit, for the session's diagnostics. */
function withAudioFilterPlan(part: PlaybackReasonPart, plan: AudioFilterPlan): PlaybackReasonPart {
	if (plan.filters.length === 0) return part;

	return { ...part, params: { ...part.params, audioFilters: plan.filters.join(","), audioFilterReason: plan.reason } };
}

function directStreamDecision({ file, audioStreamIndex, videoCodec, audioCodec, video }: PlanInput): StreamingDecision {
	const displayVideoCodec = videoCodec ?? "?";
	const displayAudioCodec = audioCodec ?? "?";
	const { hdrPassthrough, hdrLabel } = video;

	return {
		mode: "direct-stream",
		videoTranscode: false,
		audioTranscode: false,
		videoCodec,
		audioStreamIndex,
		audioChannels: file.audioChannels,
		...(hdrPassthrough ? { hdrPassthrough: true } : {}),
		reason: hdrPassthrough
			? `Remuxing to fMP4 HLS (video:${displayVideoCodec} ${hdrLabel} passthrough + audio:${displayAudioCodec} copied)`
			: `Remuxing to fMP4 HLS (video:${displayVideoCodec} + audio:${displayAudioCodec} copied)`,
		reasons: {
			video: withHdrStatus(
				hdrPassthrough
					? { code: "video.copy_hdr", params: { codec: videoCodec, hdr: hdrLabel } }
					: { code: "video.copy", params: { codec: videoCodec } },
				"direct",
			),
			audio: { code: "audio.copy", params: { codec: audioCodec } },
		},
		hdrStatus: "direct",
		formatName: file.formatName,
		durationSeconds: file.durationSeconds,
		sourceFps: file.sourceFps,
	};
}

function transcodeDecision(input: TranscodeInput): StreamingDecision {
	const {
		file,
		audioStreamIndex,
		videoCodec,
		audioCodec,
		video,
		audioTranscode,
		videoBitrateKbps,
		bandwidthCappedReason,
		profileDowngrade,
		bitrateLimitKbps,
		toneMapAvailable,
		forceSdr,
		forceTranscode,
	} = input;
	const displayVideoCodec = videoCodec ?? "?";
	const displayAudioCodec = audioCodec ?? "?";
	const videoTranscode = forceTranscode || !video.videoOk || Boolean(videoBitrateKbps);
	// Diagnostics must describe the filter ffmpeg will emit: an HDR source with
	// no usable filter, or one copied untouched, must not claim to be tone-mapped.
	const tonemap = video.isHdr && videoTranscode && toneMapAvailable;
	const depthSuffix = bitDepthSuffix(video);
	const rateSuffix = bitrateSuffix(videoBitrateKbps, bandwidthCappedReason, profileDowngrade);
	let videoReason: string;
	if (videoTranscode) {
		videoReason = videoTranscodeReason(video, displayVideoCodec, depthSuffix, rateSuffix, tonemap);
	} else {
		videoReason = `video:${displayVideoCodec} copied`;
	}
	const audioReason = audioTranscode ? `audio:${displayAudioCodec} → AAC` : `audio:${displayAudioCodec} copied`;

	const hdrStatus = resolveHdrStatus(video, forceSdr, tonemap);
	const videoPart: PlaybackReasonPart = withHdrStatus(
		videoReasonPart({
			video,
			videoTranscode,
			videoCodec,
			depth: depthSuffix,
			videoBitrateKbps,
			toneMapAvailable: tonemap,
			profileDowngrade,
			bitrateLimitKbps,
		}),
		hdrStatus,
	);
	const audioPlan = resolveAudioFilterPlan({ audioTranscode, audioChannels: file.audioChannels });
	const audioReasonPart: PlaybackReasonPart = withAudioFilterPlan(
		audioTranscode ? { code: "audio.transcode", params: { codec: audioCodec } } : { code: "audio.copy", params: { codec: audioCodec } },
		audioPlan,
	);

	return {
		mode: "transcode",
		videoTranscode,
		audioTranscode,
		videoCodec,
		videoBitrateKbps,
		tonemap,
		tonemapTransfer: tonemap ? (video.hdrTransfer ?? "smpte2084") : null,
		audioStreamIndex,
		audioChannels: file.audioChannels,
		reason: `${videoReason}; ${audioReason}`,
		reasons: { video: videoPart, audio: audioReasonPart },
		hdrStatus,
		formatName: file.formatName,
		durationSeconds: file.durationSeconds,
		sourceFps: file.sourceFps,
	};
}

/**
 * Determines whether streams need re-encoding. Output is always fMP4 HLS —
 * the only question is `-c copy` vs re-encode.
 *
 * direct-stream → both streams compatible & within bandwidth limit → -c:v copy -c:a copy (fast, lossless)
 * transcode     → one or both incompatible / bandwidth capped      → libx264 (or HW) / aac (CPU/GPU)
 */
export function decidePlaybackMode(
	file: MediaFileInfo,
	capabilities: ClientCapabilities,
	audioStreamIndex?: number,
	{ toneMapAvailable = true, forceSdr = false, videoStreamIndex, qualityProfile, forceTranscode = false }: PlaybackDecisionOptions = {},
): StreamingDecision {
	const videoCodec = normalizeCodec(file.videoCodec, VIDEO_CODEC_MAP);
	const audioCodec = normalizeCodec(file.audioCodec, AUDIO_CODEC_MAP);
	const video = judgeVideo(file, videoCodec, capabilities, forceSdr);
	const audioOk =
		!audioCodec ||
		(buildCodecSet(capabilities.audioCodecs).has(audioCodec) &&
			canCopyAudioIntoFmp4(audioCodec, file.audioStartOffsetSeconds, file.audioChannels));
	const audioTranscode = !audioOk;

	// Traffic control & bandwidth limit logic
	const serverPerStreamLimit = serverConfig.stream.maxPerStreamBandwidthKbps;
	const clientRequestedBitrate = capabilities.maxBitrate && capabilities.maxBitrate > 0 ? Math.floor(capabilities.maxBitrate) : undefined;
	const sourceBitrateKbps = file.bitRate ? Math.round(file.bitRate / 1000) : undefined;

	const {
		effectiveBitrateKbps: videoBitrateKbps,
		bandwidthCappedReason,
		profileDowngrade,
		bitrateLimitKbps,
	} = planBitrate(clientRequestedBitrate, sourceBitrateKbps, serverPerStreamLimit, qualityProfile);
	const plan: PlanInput = { file, audioStreamIndex, videoCodec, audioCodec, video };

	let decision: StreamingDecision;
	if (!forceTranscode && video.videoOk && !audioTranscode && !videoBitrateKbps) {
		decision = directStreamDecision(plan);
	} else {
		decision = transcodeDecision({
			...plan,
			audioTranscode,
			videoBitrateKbps,
			bandwidthCappedReason,
			profileDowngrade,
			bitrateLimitKbps,
			toneMapAvailable,
			forceSdr,
			forceTranscode,
		});
	}

	return {
		...decision,
		...(qualityProfile ? { qualityProfile: qualityProfile.name } : {}),
		...(videoStreamIndex === undefined ? {} : { videoStreamIndex }),
	};
}
