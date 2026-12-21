import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";

import { serverConfig } from "@/config/server/server.config";
import { mediaArtifactsService } from "@/services/artifacts/media-artifacts.service";
import { deleteFile as actualDeleteFile, getFileStats as actualGetFileStats } from "@/utils/filesystem/file.utils";

import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { pluginArtifactsService } from "./plugin.artifacts";

// The mock replaces the module, so the real implementation is captured before
// it lands: a mock that called back into the module it replaces would recurse.
const realDeleteFile = actualDeleteFile;
const realGetFileStats = actualGetFileStats;

let getFileStatsImpl: (path: string) => Promise<unknown> = realGetFileStats;
mockModuleWithRealExports("@/utils/filesystem/file.utils", {
	deleteFile: realDeleteFile,
	getFileStats: (path: string) => getFileStatsImpl(path),
});

const PLUGIN_ID = "org.reelvault.test";
const db = useTestDatabase();
let mediaFileId = "";

beforeEach(async () => {
	await mediaArtifactsService.invalidateByteTotals();
	mediaFileId = await insertMovieMediaFile(db.client(), "/media/movie.mkv", "meta-1");
});

afterEach(() => {
	getFileStatsImpl = realGetFileStats;
});

// The next test file must get the real module back.
afterAll(() => {
	restoreModuleMocks();
});

function bytes(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}

function writeChapters(text: string) {
	return pluginArtifactsService.write(PLUGIN_ID, { mediaFileId, kind: "chapters", contentType: "text/vtt", content: bytes(text) });
}

describe("pluginArtifactsService.write — per-plugin quota", () => {
	test("rejects writes above the per-plugin storage quota", async () => {
		await writeChapters("WEBVTT 1");
		await writeChapters("WEBVTT 2");
		// The stored files now report 300 MB each, so the next write is over the quota.
		getFileStatsImpl = () => Promise.resolve({ size: 300 * 1024 * 1024, mtimeMs: 0 });
		await mediaArtifactsService.invalidateByteTotals();

		await expect(writeChapters("WEBVTT 3")).rejects.toMatchObject({ code: "plugin.artifact.quota_exceeded" });
	});

	test("accepts a write that lands exactly on the per-plugin quota", async () => {
		await writeChapters("seed");
		// One stored file reporting one byte under the cap leaves room for exactly the next write.
		getFileStatsImpl = () => Promise.resolve({ size: serverConfig.plugins.artifacts.maxTotalBytesPerPlugin - 1, mtimeMs: 0 });
		await mediaArtifactsService.invalidateByteTotals();

		await expect(writeChapters("x")).resolves.toMatchObject({ kind: "chapters" });
		expect(await pluginArtifactsService.list(mediaFileId)).toHaveLength(2);
	});
});

describe("pluginArtifactsService delegation", () => {
	test("lists the stored artifacts with their download url", async () => {
		const written = await writeChapters("WEBVTT");

		const artifacts = await pluginArtifactsService.list(mediaFileId);

		expect(artifacts).toEqual([expect.objectContaining({ id: written.id, url: `/v1/media-files/${mediaFileId}/artifacts/${written.id}` })]);
	});

	test("removeForPlugin drops every artifact of that plugin owner", async () => {
		await writeChapters("WEBVTT 1");
		await writeChapters("WEBVTT 2");

		expect(await pluginArtifactsService.removeForPlugin(PLUGIN_ID)).toBe(2);
		expect(await pluginArtifactsService.list(mediaFileId)).toEqual([]);
	});
});
