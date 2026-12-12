/**
 * Turns a fixture entry into the ffmpeg argument list that produces it, and
 * names the codecs ffprobe must report for it.
 */

import {
	type AudioSpec,
	FIXTURE_SECONDS,
	type FixtureSpec,
	type Layout,
	type SubtitleSpec,
	type VideoSpec,
} from "./media-fixtures.definitions";
import type { SubtitleSource } from "./subtitle-fixtures.builder";

/** Files the builder reads: the subtitle texts, the chapter list and the cover image. */
export interface FixtureAssets {
	subtitles: ReadonlyMap<SubtitleSource, { srt: string; ass: string }>;
	chapters: string;
	cover: string;
}

const DEFAULT_SIZE = "256x144";
const DEFAULT_RATE = "25";
const DEFAULT_GOP = 50;

const VIDEO_DEFAULTS: Readonly<Record<string, string[]>> = {
	libx264: ["-preset", "fast", "-crf", "38"],
	libx265: ["-preset", "fast", "-crf", "38", "-x265-params", "log-level=error"],
	libvpx: ["-b:v", "100k", "-deadline", "realtime", "-cpu-used", "8"],
	"libvpx-vp9": ["-b:v", "0", "-crf", "50", "-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1"],
	libsvtav1: ["-crf", "52", "-preset", "10"],
	mpeg2video: ["-b:v", "250k"],
	mpeg4: ["-b:v", "180k"],
	libtheora: ["-b:v", "120k"],
	wmv2: ["-b:v", "150k"],
	mjpeg: ["-q:v", "20"],
};

/** Encoder name → the `codec_name` ffprobe reports. */
const CODEC_NAMES: Readonly<Record<string, string>> = {
	libx264: "h264",
	libx265: "hevc",
	libvpx: "vp8",
	"libvpx-vp9": "vp9",
	libsvtav1: "av1",
	libtheora: "theora",
	prores_ks: "prores",
	libopus: "opus",
	libvorbis: "vorbis",
	libmp3lame: "mp3",
	dca: "dts",
	srt: "subrip",
};

const BITRATES_KBPS: Readonly<Record<string, Partial<Record<Layout, number>>>> = {
	aac: { mono: 48, stereo: 64, "5.1": 96, "7.1": 128 },
	ac3: { stereo: 96, "5.1": 128 },
	eac3: { stereo: 64, "5.1": 96 },
	libopus: { stereo: 48 },
	libvorbis: { stereo: 64 },
	libmp3lame: { stereo: 64 },
	mp2: { stereo: 96 },
	wmav2: { stereo: 64 },
};

/** Lossless encoders given the integer samples they compress well; their default float input is stored at 24-32 bits. */
const LOSSLESS_SAMPLE_FORMAT: Readonly<Record<string, string>> = { flac: "s16", alac: "s16p" };

const CHANNELS: Readonly<Record<Layout, number>> = { mono: 1, stereo: 2, "5.1": 6, "7.1": 8 };
/** Index of the centre channel in each layout's channel order. */
const CENTRE_CHANNEL: Readonly<Record<Layout, number>> = { mono: 0, stereo: 0, "5.1": 2, "7.1": 2 };
const AMPLITUDE = { tones: 0.3, "center-only": 0.4, loud: 0.98, quiet: 0.01 } as const;

export function codecName(encoder: string): string {
	return CODEC_NAMES[encoder] ?? encoder;
}

/** The ffprobe codec names a fixture must show per stream type, in stream order (a cover image is a video stream). */
export function expectedCodecs(spec: FixtureSpec): { video: string[]; audio: string[]; subtitle: string[] } {
	const video = (spec.video ?? []).map((stream) => codecName(stream.encoder));
	if (spec.cover !== undefined) video.push("mjpeg");

	return {
		video,
		audio: (spec.audio ?? []).map((stream) => codecName(stream.encoder)),
		subtitle: (spec.subtitles ?? []).map((stream) => codecName(stream.encoder)),
	};
}

const STREAM_SUFFIX = /:[va]$/;
const UNSAFE_LABEL_CHARACTERS = /[^A-Za-z0-9._-]/g;
const FILE_EXTENSION = /\.[^.]+$/;

const flagName = (token: string): string => token.replace(STREAM_SUFFIX, "");

/** Appends a stream specifier to every flag of a flag/value list: `-crf 34` → `-crf:v:0 34`, `-b:v 1M` → `-b:v:0 1M`. */
function scoped(args: readonly string[], specifier: string): string[] {
	return args.map((token, index) => (index % 2 === 0 ? `${flagName(token)}:${specifier}` : token));
}

/** Default encoder options minus the flags a fixture sets itself (setting `-b:v` also drops `-crf`). */
function withoutOverridden(defaults: readonly string[], overrides: readonly string[]): string[] {
	const overridden = new Set(overrides.filter((_, index) => index % 2 === 0).map((token) => flagName(token)));
	if (overridden.has("-b")) overridden.add("-crf");
	const kept: string[] = [];
	for (let index = 0; index < defaults.length; index += 2) {
		const name = defaults[index] ?? "";
		if (!overridden.has(flagName(name))) kept.push(name, defaults[index + 1] ?? "");
	}

	return kept;
}

function burnedInLabel(path: string): string {
	const base = path.split("/").pop() ?? path;
	const label = base.replace(FILE_EXTENSION, "").replaceAll(UNSAFE_LABEL_CHARACTERS, "_");

	return `drawtext=text='${label} %{pts\\:hms}':x=w/40:y=h/40:fontsize=h/12:fontcolor=white:box=1:boxcolor=black@0.6`;
}

function videoInput(stream: VideoSpec): string[] {
	const size = stream.size ?? DEFAULT_SIZE;
	const rate = stream.rate ?? DEFAULT_RATE;

	return ["-f", "lavfi", "-i", `testsrc2=size=${size}:rate=${rate}:duration=${FIXTURE_SECONDS}`];
}

function videoOutput(stream: VideoSpec, index: number, label: string): string[] {
	const specifier = `v:${index}`;
	const options = [
		...withoutOverridden(VIDEO_DEFAULTS[stream.encoder] ?? [], stream.args ?? []),
		"-g",
		`${stream.gop ?? DEFAULT_GOP}`,
		"-pix_fmt",
		stream.pixFmt ?? (stream.encoder === "mjpeg" ? "yuvj420p" : "yuv420p"),
		...(stream.args ?? []),
	];
	const filters = [index === 0 ? label : "null", ...(stream.filters ?? [])].join(",");

	return [`-c:${specifier}`, stream.encoder, ...scoped(options, specifier), `-filter:${specifier}`, filters];
}

/** One sine per channel (distinct pitch, so a channel mix-up is audible); `center-only` keeps the others silent. */
function audioSource(stream: AudioSpec): string {
	const sampleRate = stream.sampleRate ?? 48000;
	const amplitude = AMPLITUDE[stream.signal ?? "tones"];
	const count = CHANNELS[stream.layout];
	const centre = CENTRE_CHANNEL[stream.layout];
	const expressions = Array.from({ length: count }, (_, channel) => {
		if (stream.signal === "center-only" && channel !== centre) return "0";

		return `${amplitude}*sin(2*PI*${220 + channel * 110}*t)`;
	});
	const duration = FIXTURE_SECONDS - (stream.lateStartSeconds ?? 0);

	return `aevalsrc=exprs='${expressions.join("|")}':channel_layout=${stream.layout}:sample_rate=${sampleRate}:duration=${duration}`;
}

function audioInput(stream: AudioSpec): string[] {
	const offset = stream.lateStartSeconds === undefined ? [] : ["-itsoffset", `${stream.lateStartSeconds}`];

	return [...offset, "-f", "lavfi", "-i", audioSource(stream)];
}

function audioOutput(stream: AudioSpec, index: number): string[] {
	const specifier = `a:${index}`;
	const kbps = BITRATES_KBPS[stream.encoder]?.[stream.layout];
	const bitrate = stream.bitrate ?? (kbps === undefined ? undefined : `${kbps}k`);
	const sampleFormat = LOSSLESS_SAMPLE_FORMAT[stream.encoder];
	const options = [
		...(bitrate === undefined ? [] : ["-b", bitrate]),
		...(sampleFormat === undefined ? [] : ["-sample_fmt", sampleFormat]),
		...(stream.args ?? []),
	];
	const metadata = [
		...(stream.language === undefined ? [] : [`-metadata:s:${specifier}`, `language=${stream.language}`]),
		...(stream.title === undefined ? [] : [`-metadata:s:${specifier}`, `title=${stream.title}`]),
	];

	return [
		`-c:${specifier}`,
		stream.encoder,
		...scoped(options, specifier),
		`-disposition:${specifier}`,
		stream.disposition ?? (index === 0 ? "default" : "0"),
		...metadata,
	];
}

function subtitleOutput(stream: SubtitleSpec, index: number): string[] {
	const specifier = `s:${index}`;

	return [
		`-c:${specifier}`,
		stream.encoder,
		`-metadata:${specifier}`,
		`language=${stream.language}`,
		...(stream.title === undefined ? [] : [`-metadata:${specifier}`, `title=${stream.title}`]),
		`-disposition:${specifier}`,
		stream.disposition ?? "0",
	];
}

function subtitleInput(stream: SubtitleSpec, assets: FixtureAssets): string[] {
	const files = assets.subtitles.get(stream.source);
	if (files === undefined) throw new Error(`No subtitle text prepared for ${stream.source}`);

	return ["-i", stream.source === "ass" ? files.ass : files.srt];
}

/** The complete ffmpeg argument list (without the binary) writing `outputPath`. */
export function buildFfmpegArgs(spec: FixtureSpec, assets: FixtureAssets, outputPath: string): string[] {
	const videos = spec.video ?? [];
	const audios = spec.audio ?? [];
	const subtitles = spec.subtitles ?? [];
	const inputs: string[] = [];
	const maps: string[] = [];
	let inputCount = 0;
	const addInput = (args: string[], map = true): number => {
		inputs.push(...args);
		if (map) maps.push("-map", `${inputCount}`);

		return inputCount++;
	};

	for (const stream of videos) addInput(videoInput(stream));
	for (const stream of audios) addInput(audioInput(stream));
	for (const stream of subtitles) addInput(subtitleInput(stream, assets));
	const coverInput = spec.cover === undefined ? undefined : addInput(["-i", assets.cover], spec.cover === "mp4");
	const chaptersInput = spec.chapters ? addInput(["-i", assets.chapters], false) : undefined;

	const label = burnedInLabel(spec.path);
	const output = [
		...videos.flatMap((stream, index) => videoOutput(stream, index, label)),
		...(spec.cover === "mp4" && coverInput !== undefined
			? [`-c:v:${videos.length}`, "mjpeg", `-disposition:v:${videos.length}`, "attached_pic"]
			: []),
		...audios.flatMap((stream, index) => audioOutput(stream, index)),
		...subtitles.flatMap((stream, index) => subtitleOutput(stream, index)),
		...(spec.cover === "mkv"
			? ["-attach", assets.cover, "-metadata:s:t:0", "mimetype=image/jpeg", "-metadata:s:t:0", "filename=cover.jpg"]
			: []),
	];

	return [
		"-v",
		"error",
		"-y",
		...inputs,
		...maps,
		...output,
		"-strict",
		"-2",
		"-map_metadata",
		"-1",
		"-map_chapters",
		chaptersInput === undefined ? "-1" : `${chaptersInput}`,
		"-fflags",
		"+bitexact",
		"-t",
		`${FIXTURE_SECONDS}`,
		...(spec.mux ?? []),
		outputPath,
	];
}
