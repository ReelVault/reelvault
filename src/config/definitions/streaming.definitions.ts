import { defineSettings, SystemSettingsCreator } from "@/config/system-settings.utils";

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

const SUBTITLE_STORAGE_MODES = ["global", "sidecar"] as const;
export type SubtitleStorageMode = (typeof SUBTITLE_STORAGE_MODES)[number];

const creator = SystemSettingsCreator("streaming");
const ffmpegCreator = SystemSettingsCreator("streaming", { onChange: { class: "service", services: ["ffmpegReload"] } });

export const STREAMING_SETTINGS_DEFINITIONS = defineSettings(
	ffmpegCreator.string("ffmpeg.path", "ffmpeg"),
	ffmpegCreator.enum("ffmpeg.preset", FFMPEG_PRESET_OPTIONS, "veryfast"),

	ffmpegCreator.number("ffmpeg.crf", 0, 51, 23),
	ffmpegCreator.number("ffmpeg.threads", 0, 64, 0),

	ffmpegCreator.enum("ffmpeg.hwaccel", FFMPEG_HWACCEL_OPTIONS, "auto"),
	ffmpegCreator.string("ffmpeg.hwaccelDevice", ""),
	// `auto` = tone-map HDR10/HLG/DV sources to SDR during transcode when a
	// supported filter (tonemapx / zscale+tonemap) is available in this ffmpeg.
	ffmpegCreator.enum("ffmpeg.toneMapping", FFMPEG_TONE_MAPPING_OPTIONS, "auto"),
	ffmpegCreator.enum("ffmpeg.toneMapAlgorithm", FFMPEG_TONE_MAP_ALGORITHM_OPTIONS, "bt2390"),
	ffmpegCreator.number("ffmpeg.gracefulShutdownTimeoutMs", 1000, Number.MAX_SAFE_INTEGER, 5000),
	// Bitrate of transcoded AAC audio in kbps; 192 is the value used before this setting existed.
	ffmpegCreator.number("ffmpeg.audioBitrateKbps", 64, 512, 192),
	// Downmix transcoded audio to stereo; off keeps the source channel layout.
	ffmpegCreator.boolean("ffmpeg.downmixToStereo", false),
	// EBU R128 normalization of transcoded multichannel audio. `auto` applies it
	// only on a downmix; `on` applies it to every multichannel transcode.
	creator.enum("audio.loudnorm", AUDIO_LOUDNORM_OPTIONS, "off"),
	// Boost the centre channel when multichannel audio is folded down to stereo.
	creator.boolean("audio.centerWeightedDownmix", false),
	// Where WebVTT renditions extracted from embedded streams are written.
	creator.enum("streaming.subtitleStorageMode", SUBTITLE_STORAGE_MODES, "global"),

	creator.number("stream.maxSessions", 1, 100, 5),
	creator.number("stream.maxSessionsPerUser", 1, 100, 3),
	// 0 = automatic from measured CPU capacity. Applies only to software video
	// transcodes; hardware transcodes and direct-stream remuxes are not capped.
	creator.number("stream.maxSoftwareTranscodes", 0, 100, 0),
	creator.number("stream.maxPerStreamBandwidthKbps", 0, Number.MAX_SAFE_INTEGER, 0),
	// Network quality profiles: 0 leaves the network uncapped. A positive value
	// caps the stream bitrate for clients on that network; the decision reports
	// the profile and the reason whenever the cap lowers the quality.
	creator.number("stream.lanQualityProfileKbps", 0, 50_000, 0),
	creator.number("stream.wanQualityProfileKbps", 0, 50_000, 0),
	creator.number("stream.hlsSegmentDurationSeconds", 1, 30, 6, { unit: "s", onChange: { class: "restart" } }),
	// 90 s = 6× heartbeat (10 s) — covers hidden-tab timer throttling (~1/min)
	// without holding dead sessions longer than a browser outage would justify.
	creator.number("stream.inactivityTimeoutMs", 5000, Number.MAX_SAFE_INTEGER, 90_000),

	creator.boolean("stream.smartAudioTrackSelection", true),
	// ffmpeg's HLS muxer packet queue; slow storage can overflow the default and
	// abort the stream ("max muxing queue size exceeded").
	creator.number("stream.hlsMaxMuxingQueueSize", 512, 8192, 2048),
	// Quiet period after the last seek before the stream jumps; 0 seeks on every request.
	creator.number("stream.seekDebounceMs", 0, 2000, 300),

	// Playlist/segment waits scale with measured core speed (up to 2x) at the call
	// site; the stored value is the base, so slow boxes keep their extra headroom.
	creator.number("stream.playlistTimeoutMs", 5_000, 300_000, 30_000, { unit: "ms" }),
	creator.number("stream.initialSegmentTimeoutMs", 1_000, 120_000, 8_000, { unit: "ms" }),
	creator.number("stream.seekSegmentTimeoutMs", 1_000, 120_000, 10_000, { unit: "ms" }),
	creator.number("stream.recoverySegmentTimeoutMs", 1_000, 120_000, 15_000, { unit: "ms" }),
	// The heartbeat cadence is advertised to the player; the reaper's timer period
	// is a function interval, so a change takes effect on the next tick.
	creator.number("stream.heartbeatIntervalMs", 1_000, 120_000, 10_000, { unit: "ms" }),
	creator.number("stream.cleanupIntervalMs", 1_000, 300_000, 10_000, { unit: "ms" }),
	creator.number("stream.sessionLimitRetryAfterSeconds", 1, 300, 15, { unit: "s" }),
	creator.number("stream.switchReleaseGraceMs", 0, 60_000, 2_000, { unit: "ms" }),
	creator.number("stream.completedRequestTtlMs", 1_000, 3_600_000, 60_000, { unit: "ms" }),
);
