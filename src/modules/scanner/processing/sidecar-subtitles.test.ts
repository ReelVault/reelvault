import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { removeTree } from "@/utils/filesystem/directory.utils";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { findSidecarSubtitles, importSidecarSubtitles, parseSidecarSubtitleName } from "./sidecar-subtitles.utils";

const db = useTestDatabase();

describe("parseSidecarSubtitleName", () => {
	test("accepts an exact-base subtitle without language", () => {
		expect(parseSidecarSubtitleName("Movie (2010)", "Movie (2010).srt")).toEqual({
			extension: "srt",
			isDefault: false,
			isForced: false,
			isHearingImpaired: false,
		});
	});

	test("parses language and flag tokens", () => {
		expect(parseSidecarSubtitleName("Movie (2010)", "Movie (2010).pl.forced.srt")).toEqual({
			extension: "srt",
			language: "pl",
			isDefault: false,
			isForced: true,
			isHearingImpaired: false,
		});
		expect(parseSidecarSubtitleName("Movie (2010)", "Movie (2010).en.default.sdh.ass")).toEqual({
			extension: "ass",
			language: "en",
			isDefault: true,
			isForced: false,
			isHearingImpaired: true,
		});
	});

	test("reads a sole hi token as Hindi", () => {
		expect(parseSidecarSubtitleName("Show", "Show.hi.srt")).toMatchObject({ language: "hin", isHearingImpaired: false });
	});

	test("reads hi beside another language as the hearing-impaired flag", () => {
		expect(parseSidecarSubtitleName("Show", "Show.en.hi.srt")).toMatchObject({ language: "en", isHearingImpaired: true });
	});

	test("keeps the three-letter Hindi spelling as Hindi", () => {
		expect(parseSidecarSubtitleName("Show", "Show.hin.srt")).toMatchObject({ language: "hin", isHearingImpaired: false });
	});

	test("rejects subtitles belonging to a different video", () => {
		expect(parseSidecarSubtitleName("Movie (2010)", "Other Show S01E01.pl.srt")).toBeNull();
		expect(parseSidecarSubtitleName("Movie (2010)", "Movie (2010).srt.bak")).toBeNull();
		expect(parseSidecarSubtitleName("Movie (2010)", "poster.jpg")).toBeNull();
	});
});

describe("findSidecarSubtitles", () => {
	let dir: string;

	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), "rv-sidecar-"));
	});

	afterAll(async () => {
		await removeTree(dir);
	});

	test("collects matching sidecars with languages and formats, sorted by path", async () => {
		const video = join(dir, "Show (2020).mkv");
		await writeFile(video, "x");
		await writeFile(join(dir, "Show (2020).pl.srt"), "x");
		await writeFile(join(dir, "Show (2020).en.ass"), "x");
		await writeFile(join(dir, "Show (2020).srt"), "x");
		await writeFile(join(dir, "Other (2021).pl.srt"), "x");

		const found = await findSidecarSubtitles(video);
		expect(found.map((f) => f.language)).toEqual(["en", "pl", "und"]);
		expect(found[0]?.format).toBe("ass");
		expect(found.every((f) => f.filePath.startsWith(dir))).toBe(true);
	});

	test("returns empty for a missing directory", async () => {
		expect(await findSidecarSubtitles(join(dir, "nope", "video.mkv"))).toEqual([]);
	});
});

describe("importSidecarSubtitles", () => {
	test("is resilient to a missing video directory", async () => {
		expect(await importSidecarSubtitles("media-1", join(tmpdir(), "rv-none", "video.mkv"))).toBe(0);
	});
});

describe("importSidecarSubtitles against stored subtitles", () => {
	let dir: string;

	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), "rv-sidecar-import-"));
		await writeFile(join(dir, "Movie.mkv"), "x");
		await writeFile(join(dir, "Movie.en.ass"), "x");
		await writeFile(join(dir, "Movie.en.sdh.srt"), "x");
		await writeFile(join(dir, "Movie.pl.forced.srt"), "x");
	});

	afterAll(async () => {
		await removeTree(dir);
	});

	async function storedSubtitles(mediaFileId: string) {
		return await db.client().select().from(schema.subtitles).where(eq(schema.subtitles.mediaFileId, mediaFileId));
	}

	test("stores one external row per missing language and keeps the first file for a language", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), join(dir, "Movie.mkv"));

		expect(await importSidecarSubtitles(mediaFileId, join(dir, "Movie.mkv"))).toBe(2);

		const rows = await storedSubtitles(mediaFileId);
		expect(
			rows.toSorted((a, b) => a.language.localeCompare(b.language)).map((row) => [row.language, row.format, row.type, row.isForced]),
		).toEqual([
			["en", "ass", "external", false],
			["pl", "srt", "external", true],
		]);
	});

	test("keeps an existing external row for a language and imports only the rest", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), join(dir, "Movie.mkv"));
		await db.client().insert(schema.subtitles).values({
			mediaFileId,
			language: "pl",
			format: "srt",
			type: "external",
			filePath: "/elsewhere/Movie.pl.srt",
		});

		expect(await importSidecarSubtitles(mediaFileId, join(dir, "Movie.mkv"))).toBe(1);

		const rows = await storedSubtitles(mediaFileId);
		expect(rows.find((row) => row.language === "pl")?.filePath).toBe("/elsewhere/Movie.pl.srt");
		expect(rows.map((row) => row.language).toSorted()).toEqual(["en", "pl"]);
	});

	test("imports nothing when every language already has an external row", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), join(dir, "Movie.mkv"));
		await db
			.client()
			.insert(schema.subtitles)
			.values([
				{ mediaFileId, language: "en", format: "srt", type: "external", filePath: "/elsewhere/Movie.en.srt" },
				{ mediaFileId, language: "pl", format: "srt", type: "external", filePath: "/elsewhere/Movie.pl.srt" },
			]);

		expect(await importSidecarSubtitles(mediaFileId, join(dir, "Movie.mkv"))).toBe(0);

		const rows = await storedSubtitles(mediaFileId);
		expect(rows.toSorted((a, b) => a.language.localeCompare(b.language)).map((row) => row.filePath)).toEqual([
			"/elsewhere/Movie.en.srt",
			"/elsewhere/Movie.pl.srt",
		]);
	});
});

describe("sidecar discovery over a 500-episode season", () => {
	const seasonEpisode = (number: number): string => `Show S01E${String(number).padStart(3, "0")}`;
	const EPISODE_COUNT = 500;

	/**
	 * A fresh directory per test: the directory listing is cached process-wide, so a shared season
	 * would make the "one listing" assertion depend on which test ran first.
	 */
	async function createSeason(): Promise<string> {
		const seasonDir = await mkdtemp(join(tmpdir(), "rv-sidecar-season-"));
		for (let episode = 1; episode <= EPISODE_COUNT; episode++) {
			await writeFile(join(seasonDir, `${seasonEpisode(episode)}.mkv`), "x");
			await writeFile(join(seasonDir, `${seasonEpisode(episode)}.en.srt`), "x");
		}
		// A directory that looks like a subtitle must never be imported: the
		// cached listing already says it is not a file, so no stat is needed.
		await mkdir(join(seasonDir, `${seasonEpisode(1)}.forced.srt`));

		return seasonDir;
	}

	test("discovers all 500 episodes with one listing and no per-candidate stats", async () => {
		const seasonDir = await createSeason();
		try {
			const fsPromises = await import("node:fs/promises");
			const fileUtils = await import("@/utils/filesystem/file.utils");
			const readdirSpy = spyOn(fsPromises, "readdir");
			const fileExistsSpy = spyOn(fileUtils, "fileExists");
			try {
				const found = await Promise.all(
					Array.from({ length: EPISODE_COUNT }, (_, index) => findSidecarSubtitles(join(seasonDir, `${seasonEpisode(index + 1)}.mkv`))),
				);

				expect(found).toHaveLength(EPISODE_COUNT);
				expect(found.every((candidates) => candidates.length === 1)).toBe(true);
				expect(found[0]).toEqual([
					{
						filePath: join(seasonDir, `${seasonEpisode(1)}.en.srt`),
						language: "en",
						format: "srt",
						isDefault: false,
						isForced: false,
						isHearingImpaired: false,
					},
				]);
				expect(found[EPISODE_COUNT - 1]?.[0]?.filePath).toBe(join(seasonDir, `${seasonEpisode(EPISODE_COUNT)}.en.srt`));
				expect(readdirSpy.mock.calls.filter(([path]) => path === seasonDir)).toHaveLength(1);
				expect(fileExistsSpy).not.toHaveBeenCalled();
			} finally {
				readdirSpy.mockRestore();
				fileExistsSpy.mockRestore();
			}
		} finally {
			await removeTree(seasonDir);
		}
	});

	test("imports the same subtitle rows at both ends of a 500-episode season", async () => {
		const seasonDir = await createSeason();
		try {
			const firstVideo = join(seasonDir, `${seasonEpisode(1)}.mkv`);
			const lastVideo = join(seasonDir, `${seasonEpisode(EPISODE_COUNT)}.mkv`);
			const firstId = await insertMovieMediaFile(db.client(), firstVideo, "season-first");
			const lastId = await insertMovieMediaFile(db.client(), lastVideo, "season-last");

			expect(await importSidecarSubtitles(firstId, firstVideo)).toBe(1);
			expect(await importSidecarSubtitles(lastId, lastVideo)).toBe(1);

			const firstRows = await db.client().select().from(schema.subtitles).where(eq(schema.subtitles.mediaFileId, firstId));
			const lastRows = await db.client().select().from(schema.subtitles).where(eq(schema.subtitles.mediaFileId, lastId));
			expect(firstRows.map((row) => [row.language, row.format, row.type, row.filePath])).toEqual([
				["en", "srt", "external", join(seasonDir, `${seasonEpisode(1)}.en.srt`)],
			]);
			expect(lastRows.map((row) => [row.language, row.format, row.type, row.filePath])).toEqual([
				["en", "srt", "external", join(seasonDir, `${seasonEpisode(EPISODE_COUNT)}.en.srt`)],
			]);
		} finally {
			await removeTree(seasonDir);
		}
	});
});
