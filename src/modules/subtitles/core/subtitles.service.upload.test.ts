import { afterEach, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { eq } from "drizzle-orm";

import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { subtitlesService } from "./subtitles.service";

const db = useTestDatabase();
const SRT = "1\n00:00:01,000 --> 00:00:02,000\nHello\n";
const PL_KEY = "0ff6169fd625ef3ee0b651290ed1e2fdeb31942468bda4c6a09a48ee6d1773de";
const EN_KEY = "3f552de965873bf169c6b5130b30d78d957ab1526a3e01ceb398e133819f7885";
const directories = [
	join(serverConfig.paths.subtitles, "by-upload", PL_KEY.slice(0, 2), PL_KEY),
	join(serverConfig.paths.subtitles, "by-upload", EN_KEY.slice(0, 2), EN_KEY),
];

afterEach(async () => {
	for (const directory of directories) await rm(directory, { recursive: true, force: true });
});

function upload(
	mediaFileId: string,
	name: string,
	language: string,
	label: string,
): Promise<Awaited<ReturnType<typeof subtitlesService.upload>>> {
	return subtitlesService.upload({ mediaFileId, language, label }, new File([SRT], name, { type: "application/x-subrip" }));
}

test("upload stores the bytes under the video key and writes a manifest", async () => {
	const mediaFileId = await insertMovieMediaFile(db.client(), "/media/movie.mkv", "movie-upload-manifest");
	const created = await upload(mediaFileId, "movie.srt", "pl", "Polski");
	const directory = directories[0] ?? "";

	const [row] = await db
		.client()
		.select({ filePath: schema.subtitles.filePath })
		.from(schema.subtitles)
		.where(eq(schema.subtitles.id, created.id));
	const manifest = (await Bun.file(join(directory, `upload-manifest-${created.id}.json`)).json()) as { fileName: string };
	const fileName = manifest.fileName;

	expect(row?.filePath).toBe(join(directory, fileName));
	expect(await Bun.file(join(directory, fileName)).text()).toBe(SRT);
	expect(manifest).toMatchObject({
		version: 1,
		pathKey: PL_KEY,
		filePath: "/media/movie.mkv",
		language: "pl",
		label: "Polski",
		format: "srt",
		fileName,
		contentHash: "f3dbec9985e9a5adec726c4be0beab46d00d9b6ef7041c807e4c9b01df6bbf24",
		size: 38,
		subtitleId: created.id,
	});
	expect(created.mediaFileId).toBe(mediaFileId);
});

test("upload decodes a UTF-16 subtitle and stores it as UTF-8", async () => {
	const mediaFileId = await insertMovieMediaFile(db.client(), "/media/movie.mkv", "movie-upload-utf16");
	const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(SRT, "utf16le")]);
	const created = await subtitlesService.upload(
		{ mediaFileId, language: "pl", label: "Polski" },
		new File([utf16], "movie.srt", { type: "application/x-subrip" }),
	);
	const [row] = await db
		.client()
		.select({ filePath: schema.subtitles.filePath })
		.from(schema.subtitles)
		.where(eq(schema.subtitles.id, created.id));

	expect(await Bun.file(row?.filePath ?? "").text()).toBe(SRT);
});

test("two uploads for one video get separate directories and rows", async () => {
	const mediaFileId = await insertMovieMediaFile(db.client(), "/media/movie.mkv", "movie-upload-two");
	const polish = await upload(mediaFileId, "movie.srt", "pl", "Polski");
	const english = await upload(mediaFileId, "movie.srt", "en", "English");

	const polishManifest = await Bun.file(join(directories[0] ?? "", `upload-manifest-${polish.id}.json`)).json();
	const englishManifest = await Bun.file(join(directories[1] ?? "", `upload-manifest-${english.id}.json`)).json();
	const rows = await db.client().select({ id: schema.subtitles.id, language: schema.subtitles.language }).from(schema.subtitles);

	expect(polishManifest.pathKey).toBe(PL_KEY);
	expect(englishManifest.pathKey).toBe(EN_KEY);
	expect(rows).toMatchObject([
		{ id: polish.id, language: "pl" },
		{ id: english.id, language: "en" },
	]);
});
