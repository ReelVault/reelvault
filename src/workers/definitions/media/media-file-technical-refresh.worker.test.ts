import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { systemSettingsStore } from "@/config/system-settings.store";
import type { FFProbeResult } from "@/integrations/ffprobe/ffprobe.types";
import { videoParser } from "@/modules/scanner/probe/video-parser.service";
import { mediaChaptersRepository } from "@/repositories/media-chapters.repository";
import { getFileStats as actualGetFileStats } from "@/utils/file.utils";
import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { refreshMediaFileTechnicalData } from "./media-file-technical-refresh.worker";

// The paths are fixtures, not real files: ffprobe and file stats leave the process.
const realGetFileStats = actualGetFileStats;
let statsImpl: (path: string) => Promise<unknown> = realGetFileStats;
mockModuleWithRealExports("@/utils/file.utils", {
	getFileStats: (path: string) => statsImpl(path),
});

const db = useTestDatabase();
const stubs: MethodStub[] = [];

function probe(chapters?: FFProbeResult["chapters"]): FFProbeResult {
	return { streams: [], format: { duration: "3600", size: "1000", bit_rate: "5000" }, chapters };
}

function stubProbe(result: FFProbeResult): void {
	stubs.push(stubMethod(videoParser, "probe", () => Promise.resolve(result)));
}

beforeEach(() => {
	statsImpl = () => Promise.resolve({ size: 1000, mtimeMs: 1234, isFile: () => true });
	systemSettingsStore.setRuntimeValue("trickplay.enabled", false);
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.clearRuntimeValues();
});

afterAll(() => restoreModuleMocks());

describe("technical refresh of chapters", () => {
	test("replaces stored chapters with the full probed list", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/with-chapters.mkv");
		await mediaChaptersRepository.replaceChaptersForMediaFile(mediaFileId, [{ title: "Stale", startSeconds: 0, endSeconds: 30, index: 0 }]);
		stubProbe(
			probe([
				{ start_time: "00:01:00.000", end_time: "00:02:00.000", tags: { title: "Second" } },
				{ start_time: "00:00:00.000", end_time: "00:01:00.000", tags: { title: "First" } },
			]),
		);

		await refreshMediaFileTechnicalData(mediaFileId);

		const rows = await mediaChaptersRepository.findByMediaFileId(mediaFileId);
		expect(rows.map((row) => [row.title, row.startSeconds, row.endSeconds, row.chapterIndex])).toEqual([
			["First", 0, 60, 0],
			["Second", 60, 120, 1],
		]);
	});

	test("clears stored chapters when the file no longer has any", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/no-chapters.mkv");
		await mediaChaptersRepository.replaceChaptersForMediaFile(mediaFileId, [{ title: "Gone", startSeconds: 0, endSeconds: 60, index: 0 }]);
		stubProbe(probe());

		await refreshMediaFileTechnicalData(mediaFileId);

		expect(await mediaChaptersRepository.findByMediaFileId(mediaFileId)).toEqual([]);
	});
});
