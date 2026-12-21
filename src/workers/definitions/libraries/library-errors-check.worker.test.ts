import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ffMpegService } from "@/integrations/ffmpeg/ffmpeg.service";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { insertLibraries, insertScanFindings, selectScanFindings } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { checkLibraryErrorsTask, createLibraryErrorsCheckDedupeKey } from "./library-errors-check.worker";

const db = useTestDatabase();
const activeStubs: Array<{ restore(): void }> = [];
const temporaryDirectories: string[] = [];

afterEach(() => {
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
	for (const directory of temporaryDirectories.splice(0)) removeTreeSync(directory);
});

/** A real library folder: two MKVs (one with an upper-case extension) and a file the scan must skip. */
function createLibraryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "reelvault-library-errors-"));
	temporaryDirectories.push(directory);
	writeFileSync(join(directory, "clean.mkv"), "matroska");
	writeFileSync(join(directory, "broken.MkV"), "matroska");
	writeFileSync(join(directory, "notes.txt"), "not media");

	return directory;
}

/** FFmpeg is the only process boundary; it reports errors for the files named in `broken`. */
function stubFfmpeg(broken: ReadonlySet<string>): string[] {
	const checked: string[] = [];
	activeStubs.push(
		stubMethod(ffMpegService, "runToCompletion", (args: string[]) => {
			const filePath = args[args.indexOf("-i") + 1] ?? "";
			checked.push(filePath);

			return Promise.resolve({ exitCode: 0, stdout: new Uint8Array(), stderr: broken.has(filePath) ? "[matroska] damaged frame" : "" });
		}),
	);

	return checked;
}

describe("library error check task", () => {
	test("checks every MKV in the library and stores a decode finding for each file FFmpeg reports", async () => {
		const library = createLibraryDirectory();
		const cleanPath = join(library, "clean.mkv");
		const brokenPath = join(library, "broken.MkV");
		await insertLibraries(db.client(), { id: "lib-1", name: "Movies", type: "movies" });
		// The fixture reuses the "Movies" library seeded above.
		const mediaFileId = await insertMovieMediaFile(db.client(), brokenPath, "meta-1");
		const checked = stubFfmpeg(new Set([brokenPath]));

		await expect(checkLibraryErrorsTask({ libraries: [{ libraryId: "lib-1", paths: [library, library] }] }, {})).resolves.toEqual({
			scannedFiles: 2,
			problematicFiles: 1,
		});

		expect(checked.toSorted()).toEqual([cleanPath, brokenPath].toSorted());
		const findings = await selectScanFindings(db.client());
		expect(
			findings.map(({ filePath, fileName, source, reason, mediaFileId, detail }) => ({
				filePath,
				fileName,
				source,
				reason,
				mediaFileId,
				detail,
			})),
		).toEqual([
			{
				filePath: brokenPath,
				fileName: "broken.MkV",
				source: "decode",
				reason: "decode_errors",
				mediaFileId,
				detail: '"[matroska] damaged frame"',
			},
		]);
	});

	test("a file that decodes cleanly again leaves the queue, and other libraries keep theirs", async () => {
		const library = createLibraryDirectory();
		const cleanPath = join(library, "clean.mkv");
		await insertLibraries(db.client(), [
			{ id: "lib-1", name: "Movies", type: "movies" },
			{ id: "lib-2", name: "Shows", type: "tv_shows" },
		]);
		const old = new Date(Date.now() - 60_000);
		await insertScanFindings(db.client(), [
			{ libraryId: "lib-1", filePath: cleanPath, fileName: "clean.mkv", source: "decode", reason: "decode_errors", updatedAt: old },
			{ libraryId: "lib-2", filePath: "/tv/e1.mkv", fileName: "e1.mkv", source: "decode", reason: "decode_errors", updatedAt: old },
		]);
		stubFfmpeg(new Set());

		await checkLibraryErrorsTask({ libraries: [{ libraryId: "lib-1", paths: [library] }] }, {});

		expect((await selectScanFindings(db.client())).map((row) => row.filePath)).toEqual(["/tv/e1.mkv"]);
	});

	test("uses the same dedupe key for the same libraries in any order", () => {
		// sha256 of the sorted library id list: ["lib-a","lib-b"]
		const dedupeKey = "082266864d3bc16981e8d735da67e8420a8f51646afe0a0e70ad9f93587ba0ae";

		expect(createLibraryErrorsCheckDedupeKey(["lib-b", "lib-a"])).toBe(dedupeKey);
		expect(createLibraryErrorsCheckDedupeKey(["lib-a", "lib-b", "lib-a"])).toBe(dedupeKey);
	});
});
