import { SystemSettingsCreator } from "@/config/system-settings.utils";

const FFMPEG_HWACCEL_OPTIONS = ["auto", "none", "nvenc", "vaapi", "qsv", "amf", "videotoolbox"] as const;
export type FfmpegHwaccelOption = (typeof FFMPEG_HWACCEL_OPTIONS)[number];

const FFMPEG_PRESET_OPTIONS = [
	"auto",
	"ultrafast",
	"superfast",
	"veryfast",
	"faster",
	"fast",
	"medium",
	"slow",
	"slower",
	"veryslow",
] as const;

const FFMPEG_TONE_MAPPING_OPTIONS = ["auto", "none"] as const;
const FFMPEG_TONE_MAP_ALGORITHM_OPTIONS = ["bt2390", "hable", "mobius", "reinhard"] as const;
const AUDIO_LOUDNORM_OPTIONS = ["off", "auto", "on"] as const;

const creator = SystemSettingsCreator("streaming");

export const STREAMING_SETTINGS_DEFINITIONS = {
	"ffmpeg.path": creator.string("ffmpeg.path", "ffmpeg"),
	"ffmpeg.preset": creator.enum("ffmpeg.preset", [...FFMPEG_PRESET_OPTIONS], "veryfast"),

	"ffmpeg.crf": creator.number("ffmpeg.crf", 0, 51, 23),
	"ffmpeg.threads": creator.number("ffmpeg.threads", 0, 64, 0),

	"ffmpeg.hwaccel": creator.enum("ffmpeg.hwaccel", [...FFMPEG_HWACCEL_OPTIONS], "auto"),
	"ffmpeg.hwaccelDevice": creator.string("ffmpeg.hwaccelDevice", ""),
	// `auto` = tone-map HDR10/HLG/DV sources to SDR during transcode when a
	// supported filter (tonemapx / zscale+tonemap) is available in this ffmpeg.
	"ffmpeg.toneMapping": creator.enum("ffmpeg.toneMapping", [...FFMPEG_TONE_MAPPING_OPTIONS], "auto"),
	"ffmpeg.toneMapAlgorithm": creator.enum("ffmpeg.toneMapAlgorithm", [...FFMPEG_TONE_MAP_ALGORITHM_OPTIONS], "bt2390"),
	"ffmpeg.gracefulShutdownTimeoutMs": creator.number("ffmpeg.gracefulShutdownTimeoutMs", 1000, Number.MAX_SAFE_INTEGER, 5000),
	// Bitrate of transcoded AAC audio in kbps; 192 is the value used before this setting existed.
	"ffmpeg.audioBitrateKbps": creator.number("ffmpeg.audioBitrateKbps", 64, 512, 192),
	// Downmix transcoded audio to stereo; off keeps the source channel layout.
	"ffmpeg.downmixToStereo": creator.boolean("ffmpeg.downmixToStereo", false),
	// EBU R128 normalization of transcoded multichannel audio. `auto` applies it
	// only on a downmix; `on` applies it to every multichannel transcode.
	"audio.loudnorm": creator.enum("audio.loudnorm", [...AUDIO_LOUDNORM_OPTIONS], "off"),
	// Boost the centre channel when multichannel audio is folded down to stereo.
	"audio.centerWeightedDownmix": creator.boolean("audio.centerWeightedDownmix", false),

	"stream.maxSessions": creator.number("stream.maxSessions", 1, 100, 5),
	"stream.maxSessionsPerUser": creator.number("stream.maxSessionsPerUser", 1, 100, 3),
	// 0 = automatic from measured CPU capacity. Applies only to software video
	// transcodes; hardware transcodes and direct-stream remuxes are not capped.
	"stream.maxSoftwareTranscodes": creator.number("stream.maxSoftwareTranscodes", 0, 100, 0),
	"stream.maxPerStreamBandwidthKbps": creator.number("stream.maxPerStreamBandwidthKbps", 0, Number.MAX_SAFE_INTEGER, 0),
	// Network quality profiles: 0 leaves the network uncapped. A positive value
	// caps the stream bitrate for clients on that network; the decision reports
	// the profile and the reason whenever the cap lowers the quality.
	"stream.lanQualityProfileKbps": creator.number("stream.lanQualityProfileKbps", 0, 50_000, 0),
	"stream.wanQualityProfileKbps": creator.number("stream.wanQualityProfileKbps", 0, 50_000, 0),
	"stream.hlsSegmentDurationSeconds": creator.number("stream.hlsSegmentDurationSeconds", 1, 30, 6, { unit: "s", restartRequired: true }),
	// 90 s = 6× heartbeat (10 s) — covers hidden-tab timer throttling (~1/min)
	// without holding dead sessions longer than a browser outage would justify.
	"stream.inactivityTimeoutMs": creator.number("stream.inactivityTimeoutMs", 5000, Number.MAX_SAFE_INTEGER, 90_000),

	"stream.smartAudioTrackSelection": creator.boolean("stream.smartAudioTrackSelection", true),
	// ffmpeg's HLS muxer packet queue; slow storage can overflow the default and
	// abort the stream ("max muxing queue size exceeded").
	"stream.hlsMaxMuxingQueueSize": creator.number("stream.hlsMaxMuxingQueueSize", 512, 8192, 2048),
	// Quiet period after the last seek before the stream jumps; 0 seeks on every request.
	"stream.seekDebounceMs": creator.number("stream.seekDebounceMs", 0, 2000, 300),
} as const;
