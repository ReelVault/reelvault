/**
 * `bun run dev-data:media [--out <dir>] [--only <text>] [--force] [--list]`
 *
 * Generates the one-minute media fixtures in `dev-data/local-media` (default,
 * git-ignored: the files are rebuilt from this script, never committed):
 * a library of files that each exercise one codec, container, track layout or
 * timing quirk, with the timecode burned into the picture. Point a local
 * ReelVault library at the folder to see how the server handles each one.
 *
 * Every generated file is checked with ffprobe against what its entry in
 * `media-fixtures.definitions.ts` declares (codecs, duration). Existing files
 * are kept unless `--force` is given. Needs `ffmpeg` and `ffprobe` on the PATH
 * (ffmpeg with libx264, libx265, libvpx, libsvtav1, libtheora, libopus,
 * libvorbis, libmp3lame, libass and freetype).
 */

import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { isRecord } from "@/utils/types/type.utils";

import { buildFfmpegArgs, expectedCodecs, type FixtureAssets } from "./media-fixtures.builder";
import { FIXTURE_SECONDS, FIXTURES, type FixtureSpec } from "./media-fixtures.definitions";
import {
	buildAss,
	buildChapterMetadata,
	buildSrt,
	buildVtt,
	encodeUtf8Bom,
	encodeUtf16Le,
	encodeWindows1250,
	type SubtitleSource,
} from "./subtitle-fixtures.builder";

const DURATION_TOLERANCE_SECONDS = 2.5;
const DEFAULT_OUTPUT = join(import.meta.dir, "..", "..", "dev-data", "local-media");
const SUBTITLE_SOURCES: readonly SubtitleSource[] = ["en", "pl", "forced", "sdh", "ass"];

interface Options {
	out: string;
	only: string | undefined;
	force: boolean;
	list: boolean;
}

interface ProbedStream {
	codec_type?: string;
	codec_name?: string;
}

function parseOptions(argv: readonly string[]): Options {
	const value = (flag: string): string | undefined => {
		const at = argv.indexOf(flag);

		return at === -1 ? undefined : argv[at + 1];
	};

	return { out: value("--out") ?? DEFAULT_OUTPUT, only: value("--only"), force: argv.includes("--force"), list: argv.includes("--list") };
}

async function run(command: string, args: readonly string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
	const proc = Bun.spawn([command, ...args], { stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);

	return { ok: code === 0, stdout, stderr };
}

/** Writes the shared inputs (subtitle texts, chapter list, cover image) into `dir`. */
async function writeAssets(dir: string): Promise<FixtureAssets> {
	const subtitles = new Map<SubtitleSource, { srt: string; ass: string }>();
	for (const source of SUBTITLE_SOURCES) {
		const srt = join(dir, `${source}.srt`);
		const ass = join(dir, `${source}.ass`);
		await Bun.write(srt, buildSrt(source));
		await Bun.write(ass, buildAss(source));
		subtitles.set(source, { srt, ass });
	}
	const chapters = join(dir, "chapters.ffmeta");
	await Bun.write(chapters, buildChapterMetadata());
	const cover = join(dir, "cover.jpg");
	const made = await run("ffmpeg", [
		"-v",
		"error",
		"-y",
		"-f",
		"lavfi",
		"-i",
		"testsrc2=size=300x450:rate=1:duration=1",
		"-frames:v",
		"1",
		cover,
	]);
	if (!made.ok) throw new Error(`Could not create the cover image: ${made.stderr}`);

	return { subtitles, chapters, cover };
}

async function exists(path: string): Promise<boolean> {
	return await stat(path).then(
		() => true,
		() => false,
	);
}

async function generate(spec: FixtureSpec, assets: FixtureAssets, out: string): Promise<string | undefined> {
	const target = join(out, spec.path);
	await mkdir(dirname(target), { recursive: true });
	const result = await run("ffmpeg", buildFfmpegArgs(spec, assets, target));
	if (result.ok) return undefined;

	await rm(target, { force: true });

	return result.stderr.trim().split("\n").slice(-3).join(" | ");
}

function probedDuration(format: unknown): number {
	if (!isRecord(format) || typeof format.duration !== "string") return Number.NaN;

	return Number.parseFloat(format.duration);
}

/** Codec lists and duration of a generated file, compared with what its entry declares. */
async function verify(spec: FixtureSpec, out: string): Promise<string | undefined> {
	const probe = await run("ffprobe", ["-v", "error", "-of", "json", "-show_streams", "-show_format", join(out, spec.path)]);
	if (!probe.ok) return `ffprobe failed: ${probe.stderr.trim()}`;

	const parsed: unknown = JSON.parse(probe.stdout);
	if (!isRecord(parsed)) return "ffprobe returned no JSON object";

	const streams = (Array.isArray(parsed.streams) ? parsed.streams : []).filter((stream): stream is ProbedStream => isRecord(stream));
	const namesOf = (type: string) => streams.filter((stream) => stream.codec_type === type).map((stream) => stream.codec_name ?? "?");
	const expected = expectedCodecs(spec);
	const problems: string[] = [];
	for (const type of ["video", "audio", "subtitle"] as const) {
		const actual = namesOf(type).join(",");
		if (actual !== expected[type].join(",")) problems.push(`${type} streams [${actual}] ≠ declared [${expected[type].join(",")}]`);
	}
	const duration = probedDuration(parsed.format);
	if (Number.isNaN(duration) || Math.abs(duration - FIXTURE_SECONDS) > DURATION_TOLERANCE_SECONDS) problems.push(`duration ${duration}s`);

	return problems.length === 0 ? undefined : problems.join("; ");
}

/** External subtitle files next to one video, in the names and encodings real libraries use. */
async function writeSidecars(out: string): Promise<string[]> {
	const base = join(out, "subtitles-external", "h264-aac-with-sidecar-subtitles");
	const polish = buildSrt("pl");
	const files: Array<[string, string | Uint8Array]> = [
		[".en.srt", buildSrt("en")],
		[".pl.srt", polish],
		[".pl.forced.srt", buildSrt("forced")],
		[".en.sdh.srt", buildSrt("sdh")],
		[".en.ass", buildAss("ass")],
		[".en.vtt", buildVtt("en")],
		[".pl-utf8-bom.srt", encodeUtf8Bom(polish)],
		[".pl-utf16le.srt", encodeUtf16Le(polish)],
		[".pl-windows1250.srt", encodeWindows1250(polish)],
	];
	for (const [suffix, content] of files) await Bun.write(`${base}${suffix}`, content);

	return files.map(([suffix]) => `subtitles-external/h264-aac-with-sidecar-subtitles${suffix}`);
}

/** Damaged inputs the scanner and streamer must survive. Derived from an already generated file. */
async function writeBroken(out: string): Promise<string[]> {
	const source = Bun.file(join(out, "containers", "h264-aac-faststart.mp4"));
	if (!(await source.exists())) return [];

	const bytes = new Uint8Array(await source.arrayBuffer());
	await Bun.write(join(out, "broken", "truncated-mp4-60-percent.mp4"), bytes.slice(0, Math.floor(bytes.length * 0.6)));
	await Bun.write(join(out, "broken", "garbage-bytes.mkv"), "This is not a Matroska file.\n".repeat(200));
	await Bun.write(join(out, "broken", "zero-bytes.mp4"), "");

	return ["broken/truncated-mp4-60-percent.mp4", "broken/garbage-bytes.mkv", "broken/zero-bytes.mp4"];
}

async function sizeKiB(path: string): Promise<number> {
	return Math.round((await stat(path)).size / 1024);
}

async function writeReadme(out: string, specs: readonly FixtureSpec[], extra: readonly string[]): Promise<void> {
	const rows: string[] = [];
	for (const spec of specs) rows.push(`| \`${spec.path}\` | ${spec.purpose} | ${await sizeKiB(join(out, spec.path))} |`);
	for (const path of extra)
		rows.push(`| \`${path}\` | Companion or damaged file (see the generator) | ${await sizeKiB(join(out, path))} |`);

	const text = `# local-media

One-minute fixtures that each exercise one codec, container, track layout or timing quirk of the media pipeline.
The timecode is burned into every picture, and each audio channel carries its own pitch, so seeks, track switches and channel mix-ups are audible and visible.

Add this folder as a library to see how the server decides, remuxes, transcodes and tags each file.

Regenerate (needs \`ffmpeg\` and \`ffprobe\`):

\`\`\`bash
bun run dev-data:media -- --force
\`\`\`

\`--only <text>\` regenerates the entries whose path contains the text, \`--list\` prints them. Each file is verified with ffprobe against its declaration.

Not covered: bitmap subtitles (PGS, VobSub) and Dolby Vision, which ffmpeg cannot author from text.

| File | What it tests | KiB |
| --- | --- | ---: |
${rows.join("\n")}
`;
	await Bun.write(join(out, "README.md"), text);
}

/** Builds (unless a kept file is already there) and verifies one fixture; returns what is wrong with it, if anything. */
async function ensureFixture(spec: FixtureSpec, assets: FixtureAssets, options: Options): Promise<string | undefined> {
	const present = await exists(join(options.out, spec.path));
	const reuse = present && !options.force;
	const error = reuse ? undefined : await generate(spec, assets, options.out);
	const problem = error === undefined ? await verify(spec, options.out) : `ffmpeg failed: ${error}`;
	console.log(`${problem === undefined ? "ok  " : "FAIL"} ${spec.path}${reuse ? " (kept)" : ""}`);

	return problem === undefined ? undefined : `${spec.path}: ${problem}`;
}

async function buildAll(selected: readonly FixtureSpec[], options: Options): Promise<string[]> {
	const scratch = await mkdtemp(join(tmpdir(), "reelvault-media-fixtures-"));
	const failures: string[] = [];
	try {
		const assets = await writeAssets(scratch);
		for (const spec of selected) {
			const failure = await ensureFixture(spec, assets, options);
			if (failure !== undefined) failures.push(failure);
		}
		if (options.only === undefined && failures.length === 0) {
			const extra = [...(await writeSidecars(options.out)), ...(await writeBroken(options.out))];
			await writeReadme(options.out, selected, extra);
		}
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}

	return failures;
}

async function main() {
	const options = parseOptions(process.argv.slice(2));
	const selected = FIXTURES.filter((spec) => options.only === undefined || spec.path.includes(options.only));
	if (options.list) {
		for (const spec of selected) console.log(`${spec.path} — ${spec.purpose}`);

		return 0;
	}
	if (selected.length === 0) {
		console.error("No fixture matches --only.");

		return 2;
	}

	const failures = await buildAll(selected, options);
	for (const failure of failures) console.error(failure);
	console.log(`${selected.length - failures.length}/${selected.length} fixtures ready in ${options.out}`);

	return failures.length === 0 ? 0 : 1;
}

process.exit(await main());
