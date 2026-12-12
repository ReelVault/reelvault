/**
 * The catalogue of one-minute media fixtures. Each entry names what it tests
 * (path + purpose); `media-fixtures.builder.ts` turns it into an ffmpeg call and
 * the script verifies the result with ffprobe against what is declared here.
 */

import type { SubtitleSource } from "./subtitle-fixtures.builder";

export const FIXTURE_SECONDS = 60;

export type Layout = "mono" | "stereo" | "5.1" | "7.1";

export interface VideoSpec {
	encoder: string;
	size?: string | undefined;
	/** ffmpeg rate expression, e.g. `25` or `30000/1001`. */
	rate?: string | undefined;
	pixFmt?: string | undefined;
	/** Keyframe distance in frames. */
	gop?: number | undefined;
	/** Encoder options as flag/value pairs. */
	args?: string[] | undefined;
	/** Extra filters after the burned-in label. */
	filters?: string[] | undefined;
}

export interface AudioSpec {
	encoder: string;
	layout: Layout;
	sampleRate?: number | undefined;
	bitrate?: string | undefined;
	args?: string[] | undefined;
	language?: string | undefined;
	title?: string | undefined;
	/** ffmpeg disposition (`default`, `comment`, `0`, …); the first track defaults to `default`. */
	disposition?: string | undefined;
	/** The track's first packet trails the video by this many seconds. */
	lateStartSeconds?: number | undefined;
	signal?: "tones" | "center-only" | "loud" | "quiet" | undefined;
}

export interface SubtitleSpec {
	source: SubtitleSource;
	encoder: "srt" | "ass" | "webvtt" | "mov_text";
	language: string;
	title?: string | undefined;
	disposition?: string | undefined;
}

export interface FixtureSpec {
	path: string;
	purpose: string;
	video?: VideoSpec[] | undefined;
	audio?: AudioSpec[] | undefined;
	subtitles?: SubtitleSpec[] | undefined;
	/** Muxer flags placed before the output path. */
	mux?: string[] | undefined;
	chapters?: boolean | undefined;
	cover?: "mkv" | "mp4" | undefined;
}

const fixture = (path: string, purpose: string, rest: Omit<FixtureSpec, "path" | "purpose">): FixtureSpec => ({ path, purpose, ...rest });
const video = (encoder: string, rest: Omit<VideoSpec, "encoder"> = {}): VideoSpec => ({ encoder, ...rest });
const audio = (encoder: string, layout: Layout = "stereo", rest: Omit<AudioSpec, "encoder" | "layout"> = {}): AudioSpec => ({
	encoder,
	layout,
	...rest,
});
const sub = (
	source: SubtitleSource,
	encoder: SubtitleSpec["encoder"],
	language: string,
	rest: Partial<SubtitleSpec> = {},
): SubtitleSpec => ({
	source,
	encoder,
	language,
	...rest,
});

const H264 = video("libx264");
const AAC = audio("aac");
const HDR10_X265 =
	"colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):max-cll=1000,400:repeat-headers=1:log-level=error";
const HLG_X265 = "colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc:repeat-headers=1:log-level=error";

const VIDEO_CODECS: FixtureSpec[] = [
	fixture("video/h264-baseline-8bit.mp4", "H.264 Baseline: the profile every client plays", {
		video: [video("libx264", { args: ["-profile", "baseline", "-level", "3.0"] })],
		audio: [AAC],
	}),
	fixture("video/h264-main-8bit.mp4", "H.264 Main profile", { video: [video("libx264", { args: ["-profile", "main"] })], audio: [AAC] }),
	fixture("video/h264-high-8bit.mkv", "H.264 High: the common remux case", { video: [H264], audio: [AAC] }),
	fixture("video/h264-high10-10bit.mkv", "H.264 High 10 (10-bit AVC): most clients cannot decode it", {
		video: [video("libx264", { pixFmt: "yuv420p10le", args: ["-profile", "high10"] })],
		audio: [AAC],
	}),
	fixture("video/h264-interlaced-tff.mkv", "Interlaced H.264, top field first (25i)", {
		video: [
			video("libx264", {
				rate: "50",
				filters: ["tinterlace=mode=interleave_top"],
				args: ["-flags", "+ilme+ildct", "-x264-params", "tff=1"],
			}),
		],
		audio: [AAC],
	}),
	fixture("video/hevc-main-8bit.mkv", "HEVC Main 8-bit", { video: [video("libx265")], audio: [AAC] }),
	fixture("video/hevc-main-8bit-hev1.mp4", "HEVC in MP4 tagged hev1 (Apple clients want hvc1)", {
		video: [video("libx265", { args: ["-tag", "hev1"] })],
		audio: [AAC],
	}),
	fixture("video/hevc-main-8bit-hvc1.mp4", "HEVC in MP4 tagged hvc1", {
		video: [video("libx265", { args: ["-tag", "hvc1"] })],
		audio: [AAC],
	}),
	fixture("video/hevc-main10-10bit.mkv", "HEVC Main 10, SDR", { video: [video("libx265", { pixFmt: "yuv420p10le" })], audio: [AAC] }),
	fixture("video/hevc-hdr10-pq.mkv", "HEVC 10-bit HDR10 (PQ, BT.2020, mastering display metadata)", {
		video: [
			video("libx265", {
				pixFmt: "yuv420p10le",
				args: ["-x265-params", HDR10_X265, "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc"],
			}),
		],
		audio: [AAC],
	}),
	fixture("video/hevc-hlg.mkv", "HEVC 10-bit HLG (ARIB STD-B67)", {
		video: [
			video("libx265", {
				pixFmt: "yuv420p10le",
				args: ["-x265-params", HLG_X265, "-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc"],
			}),
		],
		audio: [AAC],
	}),
	fixture("video/vp8.webm", "VP8 + Opus in WebM", { video: [video("libvpx")], audio: [audio("libopus")] }),
	fixture("video/vp9-8bit.webm", "VP9 profile 0 + Opus in WebM", { video: [video("libvpx-vp9")], audio: [audio("libopus")] }),
	fixture("video/vp9-10bit.mkv", "VP9 profile 2 (10-bit)", {
		video: [video("libvpx-vp9", { pixFmt: "yuv420p10le", args: ["-profile", "2"] })],
		audio: [audio("libopus")],
	}),
	fixture("video/av1-8bit.mkv", "AV1 8-bit", { video: [video("libsvtav1")], audio: [audio("libopus")] }),
	fixture("video/av1-10bit.mkv", "AV1 10-bit", { video: [video("libsvtav1", { pixFmt: "yuv420p10le" })], audio: [audio("libopus")] }),
	fixture("video/mpeg2.mpg", "MPEG-2 video + MP2 audio in a program stream (DVD-style)", {
		video: [video("mpeg2video", { rate: "25" })],
		audio: [audio("mp2")],
		mux: ["-f", "mpeg"],
	}),
	fixture("video/mpeg4-part2.avi", "MPEG-4 Part 2 (Xvid-style) + MP3 in AVI", { video: [video("mpeg4")], audio: [audio("libmp3lame")] }),
	fixture("video/theora.ogv", "Theora + Vorbis in Ogg", { video: [video("libtheora")], audio: [audio("libvorbis")], mux: ["-f", "ogg"] }),
	fixture("video/prores-proxy.mov", "ProRes Proxy 4:2:2 10-bit (editing codec) + PCM", {
		video: [video("prores_ks", { pixFmt: "yuv422p10le", size: "160x90", rate: "10", args: ["-profile", "0"] })],
		audio: [audio("pcm_s16le", "mono", { sampleRate: 8000 })],
	}),
	fixture("video/mjpeg.avi", "Motion JPEG (every frame a keyframe) + PCM", {
		video: [video("mjpeg", { size: "160x90", rate: "10" })],
		audio: [audio("pcm_s16le", "mono", { sampleRate: 8000 })],
	}),
	fixture("video/wmv2.wmv", "Windows Media Video 8 + WMA in ASF", { video: [video("wmv2")], audio: [audio("wmav2")], mux: ["-f", "asf"] }),
];

const RESOLUTION_AND_RATE: FixtureSpec[] = [
	fixture("resolution/h264-23.976fps.mkv", "Film frame rate 24000/1001", {
		video: [video("libx264", { rate: "24000/1001" })],
		audio: [AAC],
	}),
	fixture("resolution/h264-29.97fps.mkv", "NTSC frame rate 30000/1001", {
		video: [video("libx264", { rate: "30000/1001" })],
		audio: [AAC],
	}),
	fixture("resolution/h264-60fps.mkv", "60 fps", { video: [video("libx264", { rate: "60" })], audio: [AAC] }),
	fixture("resolution/h264-variable-frame-rate.mkv", "Variable frame rate (random frames dropped)", {
		video: [video("libx264", { rate: "30", filters: ["select='gt(random(0),0.35)'"] })],
		audio: [AAC],
		mux: ["-fps_mode", "vfr"],
	}),
	fixture("resolution/h264-720p.mp4", "1280x720", {
		video: [video("libx264", { size: "1280x720", args: ["-b:v", "150k"] })],
		audio: [AAC],
	}),
	fixture("resolution/h264-1080p.mkv", "1920x1080 (needs level 4.0 decoders)", {
		video: [video("libx264", { size: "1920x1080", args: ["-b:v", "200k"] })],
		audio: [AAC],
	}),
	fixture("resolution/hevc-2160p-uhd.mkv", "3840x2160 HEVC (UHD)", {
		video: [video("libx265", { size: "3840x2160", args: ["-b:v", "300k", "-preset", "ultrafast"] })],
		audio: [AAC],
	}),
	fixture("resolution/h264-portrait-180x320.mp4", "Portrait (vertical) video", {
		video: [video("libx264", { size: "180x320" })],
		audio: [AAC],
	}),
	fixture("resolution/h264-odd-size-322x182.mkv", "Dimensions that are not a multiple of 16", {
		video: [video("libx264", { size: "322x182" })],
		audio: [AAC],
	}),
	fixture("resolution/h264-anamorphic-sar-4-3.mkv", "Non-square pixels (192x144 stored, SAR 4:3)", {
		video: [video("libx264", { size: "192x144", filters: ["setsar=4/3"] })],
		audio: [AAC],
	}),
];

const AUDIO_CODECS: FixtureSpec[] = [
	fixture("audio/aac-lc-mono.mp4", "AAC-LC mono", { video: [H264], audio: [audio("aac", "mono")] }),
	fixture("audio/aac-lc-stereo-44100hz.mp4", "AAC-LC stereo at 44.1 kHz", {
		video: [H264],
		audio: [audio("aac", "stereo", { sampleRate: 44100 })],
	}),
	fixture("audio/aac-lc-5.1.mkv", "AAC-LC 5.1", { video: [H264], audio: [audio("aac", "5.1")] }),
	fixture("audio/aac-lc-7.1.mkv", "AAC-LC 7.1 (8 channels)", { video: [H264], audio: [audio("aac", "7.1")] }),
	fixture("audio/ac3-stereo.mp4", "AC-3 stereo in MP4", { video: [H264], audio: [audio("ac3")] }),
	fixture("audio/ac3-5.1.mkv", "AC-3 5.1 (Dolby Digital)", { video: [H264], audio: [audio("ac3", "5.1")] }),
	fixture("audio/eac3-5.1.mkv", "E-AC-3 5.1 (Dolby Digital Plus)", { video: [H264], audio: [audio("eac3", "5.1")] }),
	fixture("audio/eac3-stereo.mp4", "E-AC-3 stereo in MP4", { video: [H264], audio: [audio("eac3")] }),
	fixture("audio/truehd-stereo.mkv", "TrueHD (lossless; ffmpeg only muxes it into MP4 as experimental)", {
		video: [H264],
		audio: [audio("truehd", "stereo", { signal: "quiet" })],
	}),
	fixture("audio/dts-5.1.mkv", "DTS core 5.1", { video: [H264], audio: [audio("dca", "5.1", { bitrate: "768k" })] }),
	fixture("audio/flac-stereo-16khz.mkv", "FLAC stereo", { video: [H264], audio: [audio("flac", "stereo", { sampleRate: 16000 })] }),
	fixture("audio/flac-5.1-8khz.mkv", "FLAC 5.1 (multichannel lossless)", {
		video: [H264],
		audio: [audio("flac", "5.1", { sampleRate: 8000 })],
	}),
	fixture("audio/opus-stereo.mkv", "Opus stereo", { video: [H264], audio: [audio("libopus")] }),
	fixture("audio/opus-5.1.mkv", "Opus 5.1 (channel mapping family 1)", {
		video: [H264],
		audio: [audio("libopus", "5.1", { bitrate: "128k", args: ["-mapping_family", "1"] })],
	}),
	fixture("audio/vorbis-stereo.mkv", "Vorbis stereo", { video: [H264], audio: [audio("libvorbis")] }),
	fixture("audio/mp3-stereo.mp4", "MP3 in MP4", { video: [H264], audio: [audio("libmp3lame")] }),
	fixture("audio/mp3-stereo-22050hz.mkv", "MP3 at 22.05 kHz (MPEG-2 layer 3)", {
		video: [H264],
		audio: [audio("libmp3lame", "stereo", { sampleRate: 22050 })],
	}),
	fixture("audio/mp2-stereo.mkv", "MP2 (broadcast audio)", { video: [H264], audio: [audio("mp2")] }),
	fixture("audio/alac-stereo-16khz.mov", "Apple Lossless", { video: [H264], audio: [audio("alac", "stereo", { sampleRate: 16000 })] }),
	fixture("audio/pcm-s16le-mono-8khz.mkv", "Raw PCM 16-bit", { video: [H264], audio: [audio("pcm_s16le", "mono", { sampleRate: 8000 })] }),
	fixture("audio/pcm-s24le-mono-8khz.mkv", "Raw PCM 24-bit", { video: [H264], audio: [audio("pcm_s24le", "mono", { sampleRate: 4000 })] }),
	fixture("audio/wma-v2-stereo.wmv", "Windows Media Audio v2", { video: [video("wmv2")], audio: [audio("wmav2")], mux: ["-f", "asf"] }),
	fixture("audio/center-only-5.1.mkv", "5.1 with all dialogue in the centre channel (downmix must keep it audible)", {
		video: [H264],
		audio: [audio("ac3", "5.1", { signal: "center-only" })],
	}),
	fixture("audio/loud-near-0dbfs-stereo.mkv", "Very loud track (peaks near 0 dBFS) for loudness normalisation", {
		video: [H264],
		audio: [audio("aac", "stereo", { signal: "loud" })],
	}),
	fixture("audio/quiet-minus40dbfs-stereo.mkv", "Very quiet track (about -40 dBFS)", {
		video: [H264],
		audio: [audio("aac", "stereo", { signal: "quiet" })],
	}),
];

const AUDIO_ONLY: FixtureSpec[] = [
	fixture("audio-only/aac.m4a", "Audio-only AAC in M4A", { audio: [AAC], mux: ["-f", "ipod"] }),
	fixture("audio-only/mp3.mp3", "Audio-only MP3", { audio: [audio("libmp3lame")], mux: ["-f", "mp3"] }),
	fixture("audio-only/flac.flac", "Audio-only FLAC", { audio: [audio("flac", "stereo", { sampleRate: 16000 })], mux: ["-f", "flac"] }),
	fixture("audio-only/opus.opus", "Audio-only Opus", { audio: [audio("libopus")], mux: ["-f", "opus"] }),
	fixture("audio-only/vorbis.ogg", "Audio-only Vorbis", { audio: [audio("libvorbis")], mux: ["-f", "ogg"] }),
	fixture("audio-only/pcm-8khz-mono.wav", "Audio-only WAV", {
		audio: [audio("pcm_s16le", "mono", { sampleRate: 8000 })],
		mux: ["-f", "wav"],
	}),
];

const TRACKS_AND_TIMING: FixtureSpec[] = [
	fixture(
		"tracks/multi-audio-eac3-ac3-aac-commentary.mkv",
		"Three audio tracks: EAC3 5.1 en (default), AC3 5.1 pl, AAC stereo commentary",
		{
			video: [H264],
			audio: [
				audio("eac3", "5.1", { language: "eng", title: "English 5.1" }),
				audio("ac3", "5.1", { language: "pol", title: "Polski 5.1" }),
				audio("aac", "stereo", { language: "eng", title: "Director's commentary", disposition: "comment" }),
			],
		},
	),
	fixture("tracks/multi-audio-aac-en-pl-de.mp4", "Three AAC stereo tracks in MP4 (en default, pl, de)", {
		video: [H264],
		audio: [
			audio("aac", "stereo", { language: "eng" }),
			audio("aac", "stereo", { language: "pol" }),
			audio("aac", "stereo", { language: "ger" }),
		],
	}),
	fixture("tracks/video-only-no-audio.mkv", "No audio stream at all", { video: [H264] }),
	fixture("tracks/two-video-streams.mkv", "Two video streams (main + low-resolution alternative)", {
		video: [H264, video("libx264", { size: "160x90" })],
		audio: [AAC],
	}),
	fixture("tracks/cover-art-attached.mkv", "Embedded cover image as a Matroska attachment", { video: [H264], audio: [AAC], cover: "mkv" }),
	fixture("tracks/cover-art-attached-pic.mp4", "Embedded cover image as an attached_pic video stream", {
		video: [H264],
		audio: [AAC],
		cover: "mp4",
	}),
	fixture("tracks/chapters-mkv.mkv", "Five chapters", { video: [H264], audio: [AAC], chapters: true }),
	fixture("tracks/chapters-mp4.mp4", "Five chapters in MP4", { video: [H264], audio: [AAC], chapters: true }),
	fixture("timing/ac3-late-start-12s.mkv", "AC3 track whose first packet arrives at 12 s (cannot be copied into fMP4)", {
		video: [H264],
		audio: [audio("ac3", "5.1", { lateStartSeconds: 12 })],
	}),
	fixture("timing/eac3-late-start-12s.mkv", "EAC3 track whose first packet arrives at 12 s", {
		video: [H264],
		audio: [audio("eac3", "5.1", { lateStartSeconds: 12 })],
	}),
	fixture("timing/aac-late-start-12s.mkv", "AAC track starting at 12 s (copies fine)", {
		video: [H264],
		audio: [audio("aac", "stereo", { lateStartSeconds: 12 })],
	}),
	fixture("timing/ac3-late-and-early-tracks.mkv", "Late AC3 (12 s) as track 1, on-time AC3 as track 2: the default track must still play", {
		video: [H264],
		audio: [audio("ac3", "5.1", { lateStartSeconds: 12, language: "eng" }), audio("ac3", "5.1", { language: "pol" })],
	}),
	fixture("timing/mpegts-start-offset-600s.trp", "MPEG-TS whose timestamps start at 10 minutes", {
		video: [H264],
		audio: [AAC],
		mux: ["-f", "mpegts", "-output_ts_offset", "600"],
	}),
];

const SUBTITLES: FixtureSpec[] = [
	fixture("subtitles/mkv-srt-en-pl.mkv", "Embedded SubRip, English (default) and Polish", {
		video: [H264],
		audio: [AAC],
		subtitles: [sub("en", "srt", "eng", { disposition: "default" }), sub("pl", "srt", "pol")],
	}),
	fixture("subtitles/mkv-ass-styled.mkv", "Embedded ASS with styles and positioning", {
		video: [H264],
		audio: [AAC],
		subtitles: [sub("ass", "ass", "eng", { disposition: "default" })],
	}),
	fixture("subtitles/mkv-webvtt.mkv", "Embedded WebVTT in Matroska", {
		video: [H264],
		audio: [AAC],
		subtitles: [sub("en", "webvtt", "eng")],
	}),
	fixture("subtitles/mkv-forced-and-sdh.mkv", "Full track + forced-only track + hearing-impaired track", {
		video: [H264],
		audio: [AAC],
		subtitles: [
			sub("en", "srt", "eng", { title: "Full", disposition: "default" }),
			sub("forced", "srt", "eng", { title: "Forced", disposition: "forced" }),
			sub("sdh", "srt", "eng", { title: "SDH", disposition: "hearing_impaired" }),
		],
	}),
	fixture("subtitles/mkv-mixed-srt-ass-webvtt.mkv", "Three different subtitle codecs in one file", {
		video: [H264],
		audio: [AAC],
		subtitles: [sub("en", "srt", "eng"), sub("ass", "ass", "pol"), sub("en", "webvtt", "ger")],
	}),
	fixture("subtitles/mp4-mov-text-en-pl.mp4", "Embedded mov_text (tx3g) in MP4", {
		video: [H264],
		audio: [AAC],
		subtitles: [sub("en", "mov_text", "eng", { disposition: "default" }), sub("pl", "mov_text", "pol")],
	}),
	fixture("subtitles/webm-webvtt.webm", "WebVTT in WebM", {
		video: [video("libvpx-vp9")],
		audio: [audio("libopus")],
		subtitles: [sub("en", "webvtt", "eng")],
	}),
];

const CONTAINERS: FixtureSpec[] = [
	fixture("containers/h264-aac.mkv", "Matroska", { video: [H264], audio: [AAC] }),
	fixture("containers/h264-aac-faststart.mp4", "MP4 with the moov atom at the front", {
		video: [H264],
		audio: [AAC],
		mux: ["-movflags", "+faststart"],
	}),
	fixture("containers/h264-aac-moov-at-end.mp4", "MP4 with the moov atom at the end", { video: [H264], audio: [AAC] }),
	fixture("containers/h264-aac-fragmented.mp4", "Fragmented MP4 (no global index)", {
		video: [H264],
		audio: [AAC],
		mux: ["-movflags", "frag_keyframe+empty_moov+default_base_moof"],
	}),
	fixture("containers/h264-aac.m4v", "M4V extension", { video: [H264], audio: [AAC], mux: ["-f", "mp4"] }),
	fixture("containers/h264-aac.mov", "QuickTime", { video: [H264], audio: [AAC] }),
	fixture("containers/h264-aac.avi", "AVI with H.264", { video: [H264], audio: [AAC] }),
	fixture("containers/h264-aac.trp", "MPEG transport stream (.trp: a .ts file here would be parsed as TypeScript by the repo tooling)", {
		video: [H264],
		audio: [AAC],
		mux: ["-f", "mpegts"],
	}),
	fixture("containers/h264-aac.m2ts", "Blu-ray style transport stream extension", { video: [H264], audio: [AAC], mux: ["-f", "mpegts"] }),
	fixture("containers/h264-aac.flv", "Flash video", { video: [H264], audio: [AAC], mux: ["-f", "flv"] }),
];

const EDGE_CASES: FixtureSpec[] = [
	fixture("edge/h264-long-gop-25s-keyframes.mkv", "One keyframe every 25 s: segments cannot be cut where the player expects", {
		video: [video("libx264", { gop: 625, args: ["-sc_threshold", "0", "-keyint_min", "625"] })],
		audio: [AAC],
	}),
	fixture("edge/h264-all-intra.mkv", "Every frame a keyframe", {
		video: [video("libx264", { gop: 1, args: ["-crf", "46"] })],
		audio: [AAC],
	}),
	fixture("edge/h264-many-b-frames.mkv", "Deep B-frame pyramid (reordering, negative DTS)", {
		video: [video("libx264", { args: ["-bf", "8", "-b_strategy", "2"] })],
		audio: [AAC],
	}),
	fixture("edge/Zażółć gęślą jaźń [2020] (unicode & brackets).mkv", "Unicode, brackets and spaces in the file name", {
		video: [H264],
		audio: [AAC],
	}),
];

export const FIXTURES: readonly FixtureSpec[] = [
	...VIDEO_CODECS,
	...RESOLUTION_AND_RATE,
	...AUDIO_CODECS,
	...AUDIO_ONLY,
	...TRACKS_AND_TIMING,
	...SUBTITLES,
	...CONTAINERS,
	...EDGE_CASES,
];
