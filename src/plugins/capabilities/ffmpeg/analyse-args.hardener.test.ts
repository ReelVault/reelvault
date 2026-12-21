import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { insertLibraries, insertLibraryPaths } from "../../../../tests/helpers/rows.fixture";
import { useTempDir } from "../../../../tests/helpers/temp-dir.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { hardenAnalyseArgs } from "./analyse-args.hardener";

const SECURITY_VIOLATION = { category: "validation", code: "plugin.ffmpeg.security_violation" } as const;
const OUTSIDE_PATH = "/etc/reelvault-outside.mp4";
const tempDir = useTempDir();
const db = useTestDatabase();
const stubs: Array<{ restore(): void }> = [];

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
});

/** Pins the machine's ffmpeg thread budget: it is a host probe, so the test supplies the fact. */
function ffmpegThreadBudget(threads: number): void {
	stubs.push(stubMethod(systemResourcesService, "getFfmpegThreads", () => threads));
}

/**
 * A library folder registered in the test database, beside a folder no library covers. Both are real directories, so the input
 * check resolves real paths.
 */
async function libraryAndOutside(): Promise<{ library: string; outside: string }> {
	const root = tempDir();
	const library = join(root, "library");
	const outside = join(root, "outside");
	mkdirSync(library);
	mkdirSync(outside);
	const [row] = await insertLibraries(db.client(), { name: "Hardener library", type: "movies" });
	if (!row) throw new Error("Expected the library insert to return a row");
	await insertLibraryPaths(db.client(), { libraryId: row.id, stableKey: "hardener-library", path: library });

	return { library, outside };
}

/** A real file at `path`, so the input check finds it on disk. */
function touch(path: string): string {
	writeFileSync(path, "");

	return path;
}

describe("hardenAnalyseArgs refusals", () => {
	test.each(["-attach", "-dump_attachment", "-filter_script", "-filter_complex_script"])(
		"rejects the %s flag with a security violation",
		async (flag) => {
			await expect(hardenAnalyseArgs(["-i", "in.mkv", flag, "/etc/passwd", "-"], false)).rejects.toMatchObject(SECURITY_VIOLATION);
		},
	);

	test.each(["data", "concat"])("rejects the %s demuxer as an input format", async (format) => {
		await expect(hardenAnalyseArgs(["-f", format, "-i", "list.txt", "-"], false)).rejects.toMatchObject(SECURITY_VIOLATION);
	});

	test.each([
		"movie=/etc/passwd",
		"subtitles=/etc/passwd",
		"textfile=/etc/passwd",
		"drawtext=fontfile=/etc/passwd",
		"lut3d=file=/etc/passwd",
	])("rejects the %s filter with a security violation", async (filter) => {
		await expect(hardenAnalyseArgs(["-i", "in.mkv", "-vf", filter, "-"], false)).rejects.toMatchObject(SECURITY_VIOLATION);
	});

	test("rejects a plugin-supplied protocol whitelist", async () => {
		await expect(hardenAnalyseArgs(["-protocol_whitelist", "file,http", "-i", "in.mkv", "-"], false)).rejects.toMatchObject(
			SECURITY_VIOLATION,
		);
	});

	test("an input outside every library and managed directory is refused", async () => {
		const { outside } = await libraryAndOutside();
		const input = touch(join(outside, "movie.mkv"));

		await expect(hardenAnalyseArgs(["-i", input, "-f", "null", "-"], false)).rejects.toMatchObject(SECURITY_VIOLATION);
	});

	test("a relative input is refused even when it names an existing file", async () => {
		const { library } = await libraryAndOutside();
		touch(join(library, "movie.mkv"));

		await expect(hardenAnalyseArgs(["-i", "movie.mkv", "-f", "null", "-"], false)).rejects.toMatchObject(SECURITY_VIOLATION);
	});

	test("an input reached through a symbolic link from a library to an outside file is refused", async () => {
		const { library, outside } = await libraryAndOutside();
		const target = touch(join(outside, "secret.mkv"));
		symlinkSync(target, join(library, "link.mkv"));

		await expect(hardenAnalyseArgs(["-i", join(library, "link.mkv"), "-f", "null", "-"], false)).rejects.toMatchObject(SECURITY_VIOLATION);
	});

	test("an option outside the allow-list is refused, even when it is followed by an output inside the managed directory", async () => {
		const { library } = await libraryAndOutside();
		const input = touch(join(library, "movie.mkv"));
		const output = join(serverConfig.paths.transcodes, "analysis.json");

		await expect(hardenAnalyseArgs(["-i", input, "-some_future_flag", OUTSIDE_PATH, output], false)).rejects.toMatchObject(
			SECURITY_VIOLATION,
		);
	});

	test("a second output outside the managed directories is refused even when the last output is inside", async () => {
		const { library } = await libraryAndOutside();
		const input = touch(join(library, "movie.mkv"));
		const output = join(serverConfig.paths.transcodes, "analysis.json");

		await expect(hardenAnalyseArgs(["-i", input, "-y", OUTSIDE_PATH, output], false)).rejects.toMatchObject(SECURITY_VIOLATION);
	});

	test("refuses an option that writes a file named by its value, even when the output is inside", async () => {
		const { library } = await libraryAndOutside();
		const input = touch(join(library, "movie.mkv"));
		const output = join(serverConfig.paths.transcodes, "analysis.json");

		await expect(hardenAnalyseArgs(["-i", input, "-passlogfile", OUTSIDE_PATH, "-f", "null", output], false)).rejects.toMatchObject(
			SECURITY_VIOLATION,
		);
	});

	test("refuses a single output outside the managed directories", async () => {
		const { library } = await libraryAndOutside();
		const input = touch(join(library, "movie.mkv"));

		await expect(hardenAnalyseArgs(["-i", input, OUTSIDE_PATH], false)).rejects.toMatchObject(SECURITY_VIOLATION);
	});
});

describe("hardenAnalyseArgs accepted argv", () => {
	test("a library-path input is accepted, with the local-file whitelist in front of it", async () => {
		const { library } = await libraryAndOutside();
		const input = touch(join(library, "movie.mkv"));

		expect(await hardenAnalyseArgs(["-i", input, "-af", "loudnorm=I=-16", "-f", "null", "-"], false)).toEqual([
			"-protocol_whitelist",
			"file,crypto",
			"-i",
			input,
			"-af",
			"loudnorm=I=-16",
			"-f",
			"null",
			"-",
		]);
	});

	test("the value of a known option is not read as an output, so an outside path there is accepted", async () => {
		const { library } = await libraryAndOutside();
		const input = touch(join(library, "movie.mkv"));

		expect(await hardenAnalyseArgs(["-i", input, "-metadata", OUTSIDE_PATH, "-f", "null", "-"], false)).toEqual([
			"-protocol_whitelist",
			"file,crypto",
			"-i",
			input,
			"-metadata",
			OUTSIDE_PATH,
			"-f",
			"null",
			"-",
		]);
	});

	test("a requested thread count above the ffmpeg budget is clamped to the budget", async () => {
		ffmpegThreadBudget(8);
		const { library } = await libraryAndOutside();
		const input = touch(join(library, "movie.mkv"));

		expect(await hardenAnalyseArgs(["-i", input, "-threads", "9999", "-f", "null", "-"], false)).toEqual([
			"-protocol_whitelist",
			"file,crypto",
			"-i",
			input,
			"-threads",
			"8",
			"-f",
			"null",
			"-",
		]);
	});

	test("a requested thread count inside the ffmpeg budget is kept", async () => {
		ffmpegThreadBudget(8);
		const { library } = await libraryAndOutside();
		const input = touch(join(library, "movie.mkv"));

		expect(await hardenAnalyseArgs(["-i", input, "-threads", "2", "-f", "null", "-"], false)).toEqual([
			"-protocol_whitelist",
			"file,crypto",
			"-i",
			input,
			"-threads",
			"2",
			"-f",
			"null",
			"-",
		]);
	});

	test("a single output inside the managed transcode directory is accepted", async () => {
		const { library } = await libraryAndOutside();
		const input = touch(join(library, "movie.mkv"));
		const output = join(serverConfig.paths.transcodes, "analysis.json");

		expect(await hardenAnalyseArgs(["-i", input, "-f", "null", output], false)).toEqual([
			"-protocol_whitelist",
			"file,crypto",
			"-i",
			input,
			"-f",
			"null",
			output,
		]);
	});
});
