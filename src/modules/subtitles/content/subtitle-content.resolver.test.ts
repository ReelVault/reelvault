import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTree } from "@/utils/filesystem/directory.utils";

import { readExternalSubtitle, type SubtitleContent, SubtitleContentResolver, subtitleContentResolver } from "./subtitle-content.resolver";

const CONTROLLER = new AbortController();

/**
 * The stored external file and the ffmpeg extraction are the process boundaries. Each fake
 * returns a body that names the path it came from, so the assertions read the routing outcome.
 */
interface ResolverOverrides {
	externalContent?: SubtitleContent | null;
	embeddedContent?: SubtitleContent | null;
	resolveMediaFilePath?: (filePath: string) => Promise<string | undefined>;
}

function createResolver(overrides: ResolverOverrides = {}) {
	let capturedSignal: AbortSignal | undefined;
	let extracted = 0;
	const resolver = new SubtitleContentResolver({
		readExternalContent: (info) =>
			Promise.resolve(
				overrides.externalContent === undefined
					? {
							contentType: "text/plain",
							file: new Blob([`1\n00:00:01,000 --> 00:00:02,000\nexternal:${info.filePath}\n`]),
						}
					: overrides.externalContent,
			),
		resolveMediaFilePath: overrides.resolveMediaFilePath ?? ((filePath) => Promise.resolve(filePath)),
		extractEmbeddedContent: (id, mediaFilePath, streamIndex, signal) => {
			extracted += 1;
			capturedSignal = signal;

			return Promise.resolve(
				overrides.embeddedContent === undefined
					? {
							contentType: "text/vtt",
							file: new Blob([`WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nembedded:${id}:${mediaFilePath}:${streamIndex}\n`]),
						}
					: overrides.embeddedContent,
			);
		},
	});

	return { resolver, capturedSignal: () => capturedSignal, extractedCount: () => extracted };
}

describe("SubtitleContentResolver", () => {
	test("resolves external subtitles from their stored file", async () => {
		const { resolver } = createResolver();

		const content = await resolver.resolve("sub-1", {
			type: "external",
			mediaFileId: "file-1",
			streamIndex: null,
			format: "srt",
			filePath: "/media/movie.pl.srt",
		});

		expect(content.contentType).toBe("text/plain; charset=utf-8");
		expect(await content.file.text()).toBe("1\n00:00:01,000 --> 00:00:02,000\nexternal:/media/movie.pl.srt\n");
	});

	test("resolves embedded subtitles through the extractor with the cached info and the request signal", async () => {
		const { resolver, capturedSignal } = createResolver();

		const content = await resolver.resolve(
			"sub-2",
			{ type: "embedded", mediaFileId: "file-1", streamIndex: 3, format: "subrip", mediaFilePath: "/media/movie.mkv" },
			CONTROLLER.signal,
		);

		expect(content.contentType).toBe("text/vtt");
		expect(await content.file.text()).toBe("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nembedded:sub-2:/media/movie.mkv:3\n");
		expect(capturedSignal()).toBe(CONTROLLER.signal);
	});

	test("refuses HTML bytes even when the stored header claims an image or text type", async () => {
		const html = "<!doctype html><html><body>not a subtitle</body></html>";
		for (const contentType of ["image/png", "text/html"]) {
			const { resolver } = createResolver({
				embeddedContent: { contentType, file: new Blob([html]) },
			});

			await expect(
				resolver.resolve("sub-html", {
					type: "embedded",
					mediaFileId: "file-1",
					streamIndex: 2,
					format: "subrip",
					mediaFilePath: "/media/movie.mkv",
				}),
			).rejects.toMatchObject({ category: "not_found", code: "entity.not_found" });
		}
	});

	test("serves WebVTT bytes as text/vtt even when the stored header says image", async () => {
		const { resolver } = createResolver({
			embeddedContent: {
				contentType: "image/png",
				file: new Blob(["WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello\n"]),
			},
		});

		const content = await resolver.resolve("sub-vtt", {
			type: "embedded",
			mediaFileId: "file-1",
			streamIndex: 2,
			format: "subrip",
			mediaFilePath: "/media/movie.mkv",
		});

		expect(content.contentType).toBe("text/vtt");
		expect(await content.file.text()).toBe("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello\n");
	});

	test("throws not found when the external file cannot be served", async () => {
		const { resolver } = createResolver({ externalContent: null });

		await expect(
			resolver.resolve("sub-3", { type: "external", mediaFileId: "file-1", streamIndex: null, format: "srt" }),
		).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
			params: { entityType: "Subtitle content", entityId: "sub-3" },
		});
	});

	test("throws not found when extraction of an embedded track fails", async () => {
		const { resolver } = createResolver({ embeddedContent: null });

		await expect(
			resolver.resolve("sub-4", {
				type: "embedded",
				mediaFileId: "file-1",
				streamIndex: 3,
				format: "subrip",
				mediaFilePath: "/media/a.mkv",
			}),
		).rejects.toMatchObject({ category: "not_found", code: "entity.not_found" });
	});

	test("throws not found for an embedded subtitle without a media file path", async () => {
		const { resolver } = createResolver();

		await expect(
			resolver.resolve("sub-5", { type: "embedded", mediaFileId: "file-1", streamIndex: 3, format: "subrip" }),
		).rejects.toMatchObject({
			category: "not_found",
			code: "subtitle.not_found",
		});
	});

	test("throws not found for an unknown subtitle type instead of falling back to a provider", async () => {
		const { resolver } = createResolver();

		await expect(
			resolver.resolve("sub-6", { type: "weird", mediaFileId: "file-1", streamIndex: null, format: "srt" }),
		).rejects.toMatchObject({
			category: "not_found",
			code: "subtitle.not_found",
		});
	});
});

describe("SubtitleContentResolver embedded confinement", () => {
	test("throws not found for an embedded subtitle whose media path escapes its library", async () => {
		const { resolver, extractedCount } = createResolver({ resolveMediaFilePath: () => Promise.resolve(undefined) });

		await expect(
			resolver.resolve("sub-escaped", {
				type: "embedded",
				mediaFileId: "file-1",
				streamIndex: 3,
				format: "subrip",
				mediaFilePath: "/media/link-to-etc.mkv",
			}),
		).rejects.toMatchObject({ category: "not_found", code: "entity.not_found" });
		expect(extractedCount()).toBe(0);
	});
});

describe("subtitle extractability", () => {
	test("asking for an image-based track names its code instead of reporting it missing", async () => {
		await expect(
			subtitleContentResolver.resolve("sub-1", {
				type: "embedded",
				mediaFileId: "file-1",
				streamIndex: 2,
				format: "hdmv_pgs_subtitle",
				mediaFilePath: "/media/file.mkv",
			}),
		).rejects.toMatchObject({ code: "subtitle.bitmap_unsupported" });
	});
});

interface ExternalFixture {
	workDir: string;
	subtitlesRoot: string;
	movieFolder: string;
}

async function createExternalFixture(): Promise<ExternalFixture> {
	const workDir = await mkdtemp(join(tmpdir(), "reelvault-subtitle-content-"));
	const subtitlesRoot = join(workDir, "subtitles");
	const movieFolder = join(workDir, "library", "Example Movie (2024)");
	await mkdir(subtitlesRoot, { recursive: true });
	await mkdir(movieFolder, { recursive: true });

	return { workDir, subtitlesRoot, movieFolder };
}

describe("external subtitle files", () => {
	let workDir = "";
	let subtitlesRoot = "";
	let movieFolder = "";

	beforeEach(async () => {
		({ workDir, subtitlesRoot, movieFolder } = await createExternalFixture());
	});

	afterEach(async () => {
		await removeTree(workDir);
	});

	test("serves an uploaded WebVTT file from the subtitles root", async () => {
		const filePath = join(subtitlesRoot, "upload.vtt");
		await Bun.write(filePath, "WEBVTT\n");

		const content = await readExternalSubtitle(
			{
				type: "external",
				mediaFileId: "file-1",
				streamIndex: null,
				format: "vtt",
				filePath,
				mediaFilePath: join(movieFolder, "movie.mkv"),
			},
			subtitlesRoot,
		);

		expect(content?.contentType).toBe("text/vtt");
		expect(await content?.file.text()).toBe("WEBVTT\n");
	});

	test("serves a sidecar SRT the scanner imported from the folder of its video", async () => {
		const filePath = join(movieFolder, "movie.pl.srt");
		await Bun.write(filePath, "1\n00:00:01,000 --> 00:00:02,000\nCześć\n");

		const content = await readExternalSubtitle(
			{
				type: "external",
				mediaFileId: "file-1",
				streamIndex: null,
				format: "srt",
				filePath,
				mediaFilePath: join(movieFolder, "movie.mkv"),
			},
			subtitlesRoot,
		);

		expect(content?.contentType).toBe("text/plain; charset=utf-8");
		expect(await content?.file.text()).toBe("1\n00:00:01,000 --> 00:00:02,000\nCześć\n");
	});

	test("refuses a stored path outside the subtitles root and the folder of its video", async () => {
		// The file exists, so only the folder check can refuse it.
		const filePath = join(workDir, "elsewhere.srt");
		await Bun.write(filePath, "1\n");

		const content = await readExternalSubtitle(
			{
				type: "external",
				mediaFileId: "file-1",
				streamIndex: null,
				format: "srt",
				filePath,
				mediaFilePath: join(movieFolder, "movie.mkv"),
			},
			subtitlesRoot,
		);

		expect(content).toBeNull();
	});

	test("reports a sidecar deleted from disk as missing", async () => {
		const content = await readExternalSubtitle(
			{
				type: "external",
				mediaFileId: "file-1",
				streamIndex: null,
				format: "srt",
				filePath: join(movieFolder, "gone.srt"),
				mediaFilePath: join(movieFolder, "movie.mkv"),
			},
			subtitlesRoot,
		);

		expect(content).toBeNull();
	});
});

describe("external subtitle encodings", () => {
	let workDir = "";
	let subtitlesRoot = "";
	let movieFolder = "";

	beforeEach(async () => {
		({ workDir, subtitlesRoot, movieFolder } = await createExternalFixture());
	});

	afterEach(async () => {
		await removeTree(workDir);
	});

	const srtText = "1\n00:00:01,000 --> 00:00:02,000\nCześć\n";
	// Long CJK dialogue drowns the ASCII timing lines out of the NUL ratio, so
	// only the ASCII head of the file still identifies the byte order.
	const cjkSrtText = `1\n00:00:01,000 --> 00:00:02,000\n${"你好，世界。这是一个测试字幕行。".repeat(12)}\n`;

	test.each([
		["UTF-8", Buffer.from(srtText, "utf8"), srtText],
		["UTF-16LE with a BOM", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(srtText, "utf16le")]), srtText],
		["UTF-16LE without a BOM", Buffer.from(srtText, "utf16le"), srtText],
		["UTF-16LE without a BOM and CJK dialogue", Buffer.from(cjkSrtText, "utf16le"), cjkSrtText],
		["UTF-16BE without a BOM and CJK dialogue", Buffer.from(Buffer.from(cjkSrtText, "utf16le")).swap16(), cjkSrtText],
		[
			"Windows-1252",
			Buffer.concat([Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nCaf", "ascii"), Buffer.from([0xe9, 0x20, 0x80, 0x0a])]),
			"1\n00:00:01,000 --> 00:00:02,000\nCafé €\n",
		],
	])("serves a %s SRT as UTF-8", async (_encoding, bytes, expected) => {
		const filePath = join(subtitlesRoot, "encoded.srt");
		await writeFile(filePath, bytes);
		const resolver = new SubtitleContentResolver({
			readExternalContent: (info) => readExternalSubtitle(info, subtitlesRoot),
			resolveMediaFilePath: () => Promise.resolve(undefined),
			extractEmbeddedContent: () => Promise.resolve(null),
		});

		const content = await resolver.resolve("sub-encoded", {
			type: "external",
			mediaFileId: "file-1",
			streamIndex: null,
			format: "srt",
			filePath,
			mediaFilePath: join(movieFolder, "movie.mkv"),
		});

		expect(content.contentType).toBe("text/plain; charset=utf-8");
		expect(await content.file.text()).toBe(expected);
	});
});

describe("external subtitle content validation", () => {
	let workDir = "";
	let subtitlesRoot = "";
	let movieFolder = "";

	beforeEach(async () => {
		({ workDir, subtitlesRoot, movieFolder } = await createExternalFixture());
	});

	afterEach(async () => {
		await removeTree(workDir);
	});

	test("serves an ASS file from the subtitles root", async () => {
		const filePath = join(subtitlesRoot, "upload.ass");
		const text =
			"[Script Info]\nTitle: Example\n[Events]\nFormat: Layer, Start, End, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Hello\n";
		await writeFile(filePath, text);

		const content = await readExternalSubtitle(
			{
				type: "external",
				mediaFileId: "file-1",
				streamIndex: null,
				format: "ass",
				filePath,
				mediaFilePath: join(movieFolder, "movie.mkv"),
			},
			subtitlesRoot,
		);

		expect(content?.contentType).toBe("text/plain; charset=utf-8");
		expect(await content?.file.text()).toBe(text);
	});

	test("refuses an uploaded HTML file stored with a WebVTT header", async () => {
		const filePath = join(subtitlesRoot, "malicious.vtt");
		await writeFile(filePath, "<!doctype html><html><body>not a subtitle</body></html>");
		const resolver = new SubtitleContentResolver({
			readExternalContent: (info) => readExternalSubtitle(info, subtitlesRoot),
			resolveMediaFilePath: () => Promise.resolve(undefined),
			extractEmbeddedContent: () => Promise.resolve(null),
		});

		await expect(
			resolver.resolve("sub-html-file", {
				type: "external",
				mediaFileId: "file-1",
				streamIndex: null,
				format: "vtt",
				filePath,
			}),
		).rejects.toMatchObject({ category: "not_found", code: "entity.not_found" });
	});

	test("refuses a subtitle link that resolves outside the subtitles root", async () => {
		const outsidePath = join(workDir, "outside.srt");
		const text = "1\n00:00:01,000 --> 00:00:02,000\nOutside file\n";
		await writeFile(outsidePath, text);
		const linkPath = join(subtitlesRoot, "linked.srt");
		await symlink(outsidePath, linkPath);

		const content = await readExternalSubtitle(
			{
				type: "external",
				mediaFileId: "file-1",
				streamIndex: null,
				format: "srt",
				filePath: linkPath,
			},
			subtitlesRoot,
		);

		expect(content).toBeNull();
	});
});
