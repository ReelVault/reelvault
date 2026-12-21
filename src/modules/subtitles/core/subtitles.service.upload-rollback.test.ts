import { afterAll, afterEach, expect, test } from "bun:test";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";

const SRT = "1\n00:00:01,000 --> 00:00:02,000\nHello\n";
const PL_KEY = "0ff6169fd625ef3ee0b651290ed1e2fdeb31942468bda4c6a09a48ee6d1773de";
const directory = join(serverConfig.paths.subtitles, "by-upload", PL_KEY.slice(0, 2), PL_KEY);

mockModuleWithRealExports("@/services/subtitles/subtitle-upload-adoption.service", {
	writeSubtitleUploadManifest: () => Promise.reject(new Error("manifest disk full")),
});

const { subtitlesService } = await import("./subtitles.service");

const db = useTestDatabase();

afterAll(() => {
	restoreModuleMocks();
});

afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

test("upload removes the stored file and row when writing the manifest fails", async () => {
	const mediaFileId = await insertMovieMediaFile(db.client(), "/media/movie.mkv", "movie-upload-rollback");

	await expect(
		subtitlesService.upload(
			{ mediaFileId, language: "pl", label: "Polski" },
			new File([SRT], "movie.srt", { type: "application/x-subrip" }),
		),
	).rejects.toMatchObject({ category: "internal" });

	const rows = await db.client().select({ id: schema.subtitles.id }).from(schema.subtitles);
	expect(rows).toEqual([]);
	expect(await readdir(directory)).toEqual([]);
});
