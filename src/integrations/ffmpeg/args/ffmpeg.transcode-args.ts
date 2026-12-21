import type { PlaybackDecision, TranscodeConfig } from "@reelvault/sdk/common";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { getEffectiveHwaccel } from "@/integrations/ffmpeg/capabilities/ffmpeg.capabilities";
import { type DetectedHwaccel, hardwareDecodeArgs } from "@/integrations/ffmpeg/capabilities/hwaccel.utils";
import type { ToneMapConfig } from "@/integrations/ffmpeg/capabilities/tone-mapping.resolver";
import { aacCopyBitstreamArgs, hevcTagArgs } from "@/integrations/ffmpeg/output/ffmpeg.hls-muxer";
import { clamp } from "@/utils/math/math.utils";

export const AUDIO_FILTER_REASON_VALUES = ["none", "center_weighted_downmix", "loudnorm", "center_weighted_downmix+loudnorm"] as const;
export type AudioFilterReason = (typeof AUDIO_FILTER_REASON_VALUES)[number];

export function isAudioFilterReason(value: unknown): value is AudioFilterReason {
	return typeof value === "string" && (AUDIO_FILTER_REASON_VALUES as readonly string[]).includes(value);
}

export interface AudioFilterPlan {
	/** Full `-af` chain, including the base resample filter. Empty on a copy path. */
	filters: string[];
	reason: AudioFilterReason;
	/** Whether the encoder must emit stereo rather than the source channel count. */
	toStereo: boolean;
}

/** Most channels an AAC track can carry and still be appended by every browser. */
const MAX_BROWSER_AAC_CHANNELS = 6;

type AudioDecision = Pick<PlaybackDecision, "audioTranscode" | "audioChannels">;

/** 5.1→stereo pan with the centre channel elevated above the fronts; extra channels fold into both ears. */
function centerWeightedPanFilter(channels: number): string {
	const left = ["0.707*c0", "0.8*c2"];
	const right = ["0.707*c1", "0.8*c2"];
	if (channels > 3) {
		left.push("0.5*c3");
		right.push("0.5*c3");
	}
	for (let index = 4; index < channels; index++) {
		left.push(`0.354*c${index}`);
		right.push(`0.354*c${index}`);
	}

	return `pan=stereo|c0=${left.join("+")}|c1=${right.join("+")}`;
}

/**
 * Resolves the extra audio filters once, at decision time, so diagnostics can
 * report what the encoder actually runs. Both effects need a source above
 * stereo: a 2-channel file has no centre to boost and no downmix to normalize.
 */
export function resolveAudioFilterPlan(decision: AudioDecision): AudioFilterPlan {
	if (!decision.audioTranscode) return { filters: [], reason: "none", toStereo: false };

	const multichannel = (decision.audioChannels ?? 0) > 2;
	const downmix = serverConfig.ffmpeg.downmixToStereo || (serverConfig.audio.centerWeightedDownmix && multichannel);
	const centerWeighted = downmix && serverConfig.audio.centerWeightedDownmix && multichannel;
	const loudnormSetting = serverConfig.audio.loudnorm;
	const loudnorm = multichannel && (loudnormSetting === "on" || (loudnormSetting === "auto" && downmix));
	const filters = ["aresample=async=1:first_pts=0"];
	if (centerWeighted) filters.push(centerWeightedPanFilter(decision.audioChannels ?? 0));
	if (loudnorm) filters.push("loudnorm=I=-23:TP=-2:LRA=11");

	let reason: AudioFilterReason = "none";
	if (centerWeighted && loudnorm) reason = "center_weighted_downmix+loudnorm";
	else if (centerWeighted) reason = "center_weighted_downmix";
	else if (loudnorm) reason = "loudnorm";

	return { filters, reason, toStereo: downmix };
}

export function buildTranscodeAudioArgs(decision: PlaybackDecision): string[] {
	if (!decision.audioTranscode) return ["-c:a", "copy", ...aacCopyBitstreamArgs(decision)];

	const plan = resolveAudioFilterPlan(decision);

	return [
		"-c:a",
		"aac",
		"-af",
		plan.filters.join(","),
		"-b:a",
		`${serverConfig.ffmpeg.audioBitrateKbps}k`,
		...audioChannelArgs(decision, plan.toStereo),
	];
}

function audioChannelArgs(decision: PlaybackDecision, toStereo: boolean): string[] {
	if (toStereo) return ["-ac", "2"];

	if (!decision.audioChannels) return [];

	// The AAC encoder writes 7.1 with a channel configuration browsers refuse to append, so 5.1 is the ceiling.
	return ["-ac", `${Math.min(decision.audioChannels, MAX_BROWSER_AAC_CHANNELS)}`];
}

/**
 * HDR→SDR conversion chain for this ffmpeg build, or `null` when tone-mapping
 * is disabled in settings or no usable filter exists (legacy behavior). The
 * chain ends on `format=yuv420p`, so hardware-upload branches can append their
 * `format=nv12,hwupload` tail directly.
 */
export function buildToneMapFilterChain(decision: PlaybackDecision, toneMap: ToneMapConfig): string | null {
	if (!decision.tonemap || toneMap.method === "none") return null;

	const algorithm = toneMap.algorithm;
	if (toneMap.method === "tonemapx") {
		// tonemapx reads the transfer/primaries from frame metadata itself and
		// emits the target SDR format in one filter.
		return `tonemapx=t=bt709:p=bt709:m=bt709:tonemap=${algorithm}:format=yuv420p`;
	}

	// zscale needs the incoming PQ/HLG signal declared explicitly before the
	// linear-light conversion, otherwise untagged BT.2020 input is misread.
	const transfer = decision.tonemapTransfer ?? "smpte2084";

	return `setparams=color_primaries=bt2020:color_trc=${transfer}:colorspace=bt2020nc,zscale=t=linear:npl=100,tonemap=${algorithm}:desat=0,zscale=p=bt709:t=bt709:m=bt709:r=tv,format=yuv420p`;
}

/** Decoded-frame format that keeps frames on the accelerator; families without one decode in RAM. */
const ZERO_COPY_OUTPUT_FORMAT: Partial<Record<DetectedHwaccel["type"], string>> = { nvenc: "cuda", vaapi: "vaapi", qsv: "qsv" };

/**
 * Builds hardware-accelerated input flags for decoding.
 *
 * VAAPI and QSV require `-hwaccel_output_format` so that decoded frames stay in
 * GPU memory (zero-copy path). Without it FFmpeg copies every frame to system
 * RAM on decode and back to GPU on encode — negating the hardware advantage.
 *
 * AMF has no zero-copy output format in this path: it still decodes through
 * d3d11va, with the frames downloaded to system RAM for the software filters.
 *
 * VideoToolbox needs `-allow_sw 1` so FFmpeg can fall back to a software
 * decoder when the hardware VTB session limit is reached, instead of erroring.
 *
 * Tone-mapped sessions deliberately DROP `-hwaccel_output_format`: software
 * filters (tonemapx/zscale) cannot consume GPU-resident frames, so decoded
 * frames land in system RAM and the hardware stays in the encode step only.
 */
export function buildHwaccelInputArgs(
	decision: PlaybackDecision,
	hw: ReturnType<typeof getEffectiveHwaccel> | undefined,
	toneMap: ToneMapConfig,
): string[] {
	if (!decision.videoTranscode || decision.forceSoftware) return [];

	const effectiveHw = hw ?? getEffectiveHwaccel();

	if (effectiveHw.type === "videotoolbox") return [...hardwareDecodeArgs(effectiveHw), "-allow_sw", "1"];

	const zeroCopyFormat = ZERO_COPY_OUTPUT_FORMAT[effectiveHw.type];
	// Families without a zero-copy format (AMF, software) keep the RAM-download
	// decode instead of dropping hardware decode entirely.
	if (zeroCopyFormat === undefined) return hardwareDecodeArgs(effectiveHw);

	// Drop the zero-copy output format when a software tone-map filter will run.
	// NVENC always drops it: its encoder args force `-pix_fmt yuv420p`, which inserts
	// a CPU scale filter that cannot read CUDA frames ("Impossible to convert between
	// the formats supported by the filter ... auto_scale_0"), so every NVENC transcode
	// failed before the first segment. NVENC uploads the system-RAM frames itself.
	const keepFramesInRam = effectiveHw.type === "nvenc" || Boolean(decision.tonemap && toneMap.method !== "none");
	if (keepFramesInRam) return hardwareDecodeArgs(effectiveHw);

	// `-hwaccel_output_format` keeps decoded frames on the accelerator (zero-copy);
	// without it every frame round-trips through system RAM before the encoder.
	const decode = hardwareDecodeArgs(effectiveHw);

	return [...decode.slice(0, 2), "-hwaccel_output_format", zeroCopyFormat, ...decode.slice(2)];
}

/**
 * direct-stream       → copy video as-is (free)
 * transcode + ok      → copy
 * transcode + not ok  → re-encode via configured encoder (libx264 / hardware)
 *
 * GOP sizing: `-g` sets the maximum keyframe interval (in frames).
 * `-keyint_min 1` allows the encoder to insert extra keyframes at scene cuts,
 * improving seek accuracy without adding unnecessary forced keyframes.
 * The `force_key_frames` expression is the hard guarantee for HLS segment
 * boundaries — it fires at every `hlsSegmentDuration` seconds regardless of GOP.
 */
function buildHlsGopArgs(hlsSegmentDuration: number, sourceFps?: number | null): string[] {
	// framesPerHlsSegment is the assumed 24 fps source. For higher frame rates size
	// the GOP from the real fps (clamped to 1-2.5 segments of frames) so 60 fps
	// sources don't keyframe 2.5× more often than the segment boundaries need.
	const assumedFps = serverConfig.stream.framesPerHlsSegment;
	const fps = sourceFps && sourceFps > 0 ? sourceFps : assumedFps;
	const gop = Math.round(hlsSegmentDuration * clamp(fps, assumedFps, assumedFps * 2.5));

	return ["-g", `${gop}`, "-keyint_min", "1", "-force_key_frames", `expr:gte(t,n_forced*${hlsSegmentDuration})`];
}

export function buildTranscodeVideoArgs(
	decision: PlaybackDecision,
	config: TranscodeConfig,
	hw: ReturnType<typeof getEffectiveHwaccel> | undefined,
	toneMap: ToneMapConfig,
): string[] {
	if (!decision.videoTranscode) return ["-c:v", "copy", ...hevcTagArgs(decision.videoCodec)];

	const gopArgs = buildHlsGopArgs(config.hlsSegmentDuration, decision.sourceFps);
	// forceSoftware (one-shot fallback after an encoder failure) skips hardware
	// encoders entirely and falls through to libx264 below.
	const effectiveHw = decision.forceSoftware ? undefined : (hw ?? getEffectiveHwaccel());
	// HDR sessions prepend the tone-mapping chain to every encoder's filter
	// graph; null = tone-mapping off/unavailable → legacy args verbatim.
	const toneMapChain = buildToneMapFilterChain(decision, toneMap);
	const vfArgs = toneMapChain ? ["-vf", toneMapChain] : [];

	switch (effectiveHw?.type ?? "none") {
		case "nvenc":
			return buildNvencArgs(decision, vfArgs, gopArgs);
		case "vaapi":
			return buildVaapiArgs(decision, toneMapChain, gopArgs);
		case "qsv":
			return buildQsvArgs(decision, vfArgs, gopArgs);
		case "amf":
			return buildAmfArgs(decision, vfArgs, gopArgs);
		case "videotoolbox":
			return buildVideoToolboxArgs(decision, vfArgs, gopArgs);
		case "none":
			return buildSoftwareVideoArgs(decision, toneMapChain, gopArgs);
		default:
			return buildSoftwareVideoArgs(decision, toneMapChain, gopArgs);
	}
}

/**
 * Bitrate ceiling shared by every encoder. The fallback flag is the encoder's
 * own quality mode (`-cq:v`, `-qp`, `-crf`, …); a bitrate target always emits
 * the same `-b:v`/`-maxrate` pair, with `bufsize` where the encoder uses it.
 */
function buildVideoRateArgs(
	bitrateKbps: number | null | undefined,
	fallback: string[],
	options: { rc?: string | undefined; maxrateFlag?: string | undefined; bufsize?: boolean | undefined } = {},
): string[] {
	if (!bitrateKbps) return fallback;

	const args: string[] = [];
	if (options.rc) args.push("-rc:v", options.rc);
	args.push("-b:v", `${bitrateKbps}k`, options.maxrateFlag ?? "-maxrate", `${bitrateKbps}k`);
	if (options.bufsize !== false) args.push("-bufsize", `${bitrateKbps * 2}k`);

	return args;
}

function buildNvencArgs(decision: PlaybackDecision, vfArgs: string[], gopArgs: string[]): string[] {
	// VBR with hard ceiling: quality adapts inside the cap.
	const bitrateArgs = buildVideoRateArgs(decision.videoBitrateKbps, ["-cq:v", "23"], { rc: "vbr" });

	return [
		"-c:v",
		"h264_nvenc",
		"-preset",
		"p4",
		"-tune",
		"ll", // low-latency tuning — reduces encode delay for streaming
		...bitrateArgs,
		...vfArgs,
		"-pix_fmt",
		"yuv420p",
		...gopArgs,
	];
}

function buildVaapiArgs(decision: PlaybackDecision, toneMapChain: string | null, gopArgs: string[]): string[] {
	const bitrateArgs = buildVideoRateArgs(decision.videoBitrateKbps, ["-qp", "23"], { bufsize: false });

	return [
		"-c:v",
		"h264_vaapi",
		"-vf",
		// Frames may be on the GPU (zero-copy decode) or in system RAM (software decode). `hwupload` passes GPU frames through
		// and uploads RAM frames; `scale_vaapi` then converts every surface to nv12. A 10-bit source (HEVC Main10) otherwise
		// reaches h264_vaapi as p010 and the encoder refuses it with "No usable encoding profile found" (exit 218).
		toneMapChain ? `${toneMapChain},format=nv12,hwupload` : "hwupload,scale_vaapi=format=nv12",
		...bitrateArgs,
		...gopArgs,
	];
}

function buildQsvArgs(decision: PlaybackDecision, vfArgs: string[], gopArgs: string[]): string[] {
	const bitrateArgs = buildVideoRateArgs(decision.videoBitrateKbps, ["-global_quality", "23", "-look_ahead", "1"], {
		bufsize: false,
	});

	return ["-c:v", "h264_qsv", "-preset", "medium", ...bitrateArgs, ...vfArgs, ...gopArgs];
}

function buildAmfArgs(decision: PlaybackDecision, vfArgs: string[], gopArgs: string[]): string[] {
	const bitrateArgs = buildVideoRateArgs(decision.videoBitrateKbps, ["-quality:v", "balanced"], { rc: "vbr_peak" });

	return ["-c:v", "h264_amf", ...bitrateArgs, ...vfArgs, "-pix_fmt", "yuv420p", ...gopArgs];
}

function buildVideoToolboxArgs(decision: PlaybackDecision, vfArgs: string[], gopArgs: string[]): string[] {
	const bitrateArgs = buildVideoRateArgs(decision.videoBitrateKbps, ["-q:v", "65"], {
		maxrateFlag: "-maxrate:v",
		bufsize: false,
	});

	return [
		"-c:v",
		"h264_videotoolbox",
		"-realtime",
		"1", // prefer lower latency over throughput on Apple Silicon
		...bitrateArgs,
		...vfArgs,
		"-pix_fmt",
		"yuv420p",
		...gopArgs,
	];
}

// Software fallback — libx264. "auto" preset/resolution scales with the
// measured core speed: Pi-class hardware cannot sustain veryfast 1080p, so
// it degrades preset + output resolution instead of stalling the client.
function buildSoftwareVideoArgs(decision: PlaybackDecision, toneMapChain: string | null, gopArgs: string[]): string[] {
	const speedFactor = systemResourcesService.getSpeedFactor();
	const preset = resolveSoftwarePreset(serverConfig.ffmpeg.preset, speedFactor);
	const { width: resolutionCap, height: resolutionHeightCap } = resolutionCaps(speedFactor);
	const lookahead = speedFactor >= 0.5 ? 10 : 5;
	const crf = serverConfig.ffmpeg.crf.toString();

	const bitrateArgs = buildVideoRateArgs(decision.videoBitrateKbps, ["-crf", crf]);

	return [
		"-c:v",
		"libx264",
		"-preset",
		preset,
		...bitrateArgs,
		"-sc_threshold",
		"0", // disable scene-detection keyframes — force_key_frames is the sole boundary source
		"-profile:v",
		"high",
		"-level",
		"4.1",
		"-x264opts:0",
		`subme=0:me_range=16:rc_lookahead=${lookahead}:me=hex:open_gop=0`,
		"-vf",
		`${toneMapChain ? `${toneMapChain},` : ""}setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709,scale=trunc(min(max(iw\\,ih*a)\\,min(${resolutionCap}\\,${resolutionHeightCap}*a))/2)*2:trunc(min(max(iw/a\\,ih)\\,min(${resolutionCap}/a\\,${resolutionHeightCap}))/2)*2,format=yuv420p`,
		"-pix_fmt",
		"yuv420p",
		...gopArgs,
	];
}

/** Picks the libx264 preset: an explicit setting wins unless it is "auto", which scales with CPU speed. */
function resolveSoftwarePreset(presetSetting: string | undefined, speedFactor: number): string {
	if (presetSetting && presetSetting !== "auto") return presetSetting;

	if (speedFactor >= 1) return "veryfast";

	if (speedFactor >= 0.35) return "superfast";

	return "ultrafast";
}

/** Output resolution caps for the software encoder, degraded on slow hardware. */
function resolutionCaps(speedFactor: number): { width: number; height: number } {
	if (speedFactor >= 1) return { width: 1920, height: 1080 };

	if (speedFactor >= 0.35) return { width: 1280, height: 720 };

	return { width: 854, height: 480 };
}
