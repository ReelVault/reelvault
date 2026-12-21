import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { subtitleContentCache } from "@/modules/subtitles/content/subtitle-content.cache";
import { subtitlesService } from "@/modules/subtitles/core/subtitles.service";
import { subtitleExtractorService } from "@/modules/subtitles/extract/subtitle-extractor.service";
import { subtitleInfoCache } from "@/modules/subtitles/info/subtitle-info.cache";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { insertSubtitles } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { mediaService } from "./media-files.service";

const db = useTestDatabase();
const stubs: Array<{ restore(): void }> = [];

afterEach(async () => {
	for (const stub of stubs.splice(0)) stub.restore();
	await subtitleInfoCache.invalidateAndWait("sub-1");
	subtitleContentCache.invalidate("sub-1");
});

test("relocating a file makes the next subtitle fetch extract from the new path", async () => {
	const root = await mkdtemp(join(tmpdir(), "rv-relocate-"));
	try {
		await librariesRepository.createAndRead({ name: "Movies", type: "movies", paths: [{ path: root }] });
		const oldPath = join(root, "movie.mkv");
		const newPath = join(root, "renamed.mkv");
		await Bun.write(oldPath, "fake video");
		const mediaFileId = await insertMovieMediaFile(db.client(), oldPath, "meta-1");
		await insertSubtitles(db.client(), {
			id: "sub-1",
			mediaFileId,
			language: "eng",
			format: "subrip",
			type: "embedded",
			streamIndex: 2,
		});
		const extractedFrom: string[] = [];
		stubs.push(
			stubMethod(subtitleExtractorService, "extractToVtt", (id: string, mediaFilePath: string, streamIndex: number | null | undefined) => {
				extractedFrom.push(mediaFilePath);

				return Promise.resolve({
					contentType: "text/vtt",
					file: new Blob([`WEBVTT\n\nextracted:${id}:${mediaFilePath}:${streamIndex}\n`]),
				});
			}),
		);
		expect(await (await subtitlesService.getContent("sub-1")).file.text()).toBe(`WEBVTT\n\nextracted:sub-1:${oldPath}:2\n`);

		await mediaService.relocate(mediaFileId, { fileName: "renamed.mkv" });

		expect(await Bun.file(newPath).exists()).toBeTrue();
		expect(await Bun.file(oldPath).exists()).toBeFalse();
		expect((await subtitleInfoCache.getOrSet("sub-1")).mediaFilePath).toBe(newPath);
		expect(await (await subtitlesService.getContent("sub-1")).file.text()).toBe(`WEBVTT\n\nextracted:sub-1:${newPath}:2\n`);
		expect(extractedFrom).toEqual([oldPath, newPath]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
