import { describe, expect, test } from "bun:test";

import type { MediaFileFilters, MediaFileSorting } from "@reelvault/sdk/common";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { buildOrderBy, buildWhereConditions, resolveSortOrder } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { withTiebreaker } from "@/integrations/drizzle-orm/query/parsing/sorting.parser";
import { mediaFileQueryMap } from "@/repositories/media/media-files.utils";
import { refreshDefaultVideoHeight } from "@/repositories/media/media-files/default-video-height.writer";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";

import { useTestDatabase } from "../../../tests/helpers/test-database.helper";

const db = useTestDatabase();

const LIBRARY_ID = "lib-filters";

/**
 * Four real files with distinct numeric, boolean, technical and date values.
 * Each has its own movie so the per-target default-file uniqueness rule cannot
 * interfere with the flags the filters are meant to see.
 */
async function seedFiles(): Promise<void> {
	const client = db.client();
	await client.insert(schema.libraries).values({ id: LIBRARY_ID, name: "Filter fixtures", type: "movies" });
	await client.insert(schema.metadata).values([
		{ id: "meta-a", stableKey: "meta-a", title: "Alpha", type: "movie", releaseDate: "2000-01-01" },
		{ id: "meta-b", stableKey: "meta-b", title: "Bravo", type: "movie", releaseDate: "2001-01-01" },
		{ id: "meta-c", stableKey: "meta-c", title: "Charlie", type: "movie", releaseDate: "2002-01-01" },
	]);
	await client.insert(schema.movies).values([
		{ id: "movie-a", stableKey: "movie-a", metadataId: "meta-a" },
		{ id: "movie-b", stableKey: "movie-b", metadataId: "meta-b" },
		{ id: "movie-c", stableKey: "movie-c", metadataId: "meta-c" },
	]);
	await client.insert(schema.mediaFiles).values([
		{
			id: "file-a",
			libraryId: LIBRARY_ID,
			metadataId: "meta-a",
			movieId: "movie-a",
			fileName: "alpha-1080.mkv",
			filePath: "/media/alpha-1080.mkv",
			formatName: "matroska,webm",
			edition: "Director's Cut",
			qualityTag: "4K UHD",
			source: "BluRay",
			size: 1_000,
			duration: 100,
			bitRate: 1_000,
			isDefault: true,
			isEnabled: true,
			createdAt: new Date("2024-01-10T12:00:00Z"),
		},
		{
			id: "file-b",
			libraryId: LIBRARY_ID,
			metadataId: "meta-b",
			movieId: "movie-b",
			fileName: "bravo-2160.mkv",
			filePath: "/media/bravo-2160.mkv",
			formatName: "mp4",
			edition: "Theatrical",
			qualityTag: "1080p",
			source: "WEB-DL",
			size: 2_000,
			duration: 200,
			bitRate: 2_000,
			isDefault: false,
			isEnabled: false,
			createdAt: new Date("2024-02-10T12:00:00Z"),
		},
		{
			id: "file-c",
			libraryId: LIBRARY_ID,
			metadataId: "meta-c",
			movieId: "movie-c",
			fileName: "charlie-720.mkv",
			filePath: "/media/charlie-720.mkv",
			formatName: "matroska",
			size: 3_000,
			duration: 300,
			bitRate: 3_000,
			isDefault: false,
			isEnabled: true,
			createdAt: new Date("2024-03-10T12:00:00Z"),
		},
	]);
	await client.insert(schema.mediaFileVideoStreams).values([
		{ mediaFileId: "file-a", index: 0, codecName: "h264", width: 1920, height: 1080 },
		{ mediaFileId: "file-b", index: 0, codecName: "hevc", width: 3840, height: 2160, colorTransfer: "smpte2084" },
		{ mediaFileId: "file-c", index: 0, codecName: "vp9", width: 1280, height: 720, colorTransfer: "arib-std-b67", doviProfile: 5 },
	]);
	await client.insert(schema.mediaFileAudioStreams).values([
		{ mediaFileId: "file-a", index: 0, codecName: "aac", channels: 2, language: "eng" },
		{ mediaFileId: "file-b", index: 0, codecName: "eac3", channels: 6, language: "deu" },
		{ mediaFileId: "file-c", index: 0, codecName: "opus", channels: 2, language: "fra" },
	]);
	await client.insert(schema.subtitles).values([
		{ mediaFileId: "file-a", language: "eng", format: "srt", filePath: "/media/alpha-1080.eng.srt" },
		{ mediaFileId: "file-b", language: "deu", format: "srt", filePath: "/media/bravo-2160.deu.srt" },
		{ mediaFileId: "file-c", language: "fra", format: "srt", filePath: "/media/charlie-720.fra.srt" },
	]);
	// Direct stream inserts bypass the ingest writers, so refresh the height
	// invariant they maintain before any resolution sort reads it.
	await refreshDefaultVideoHeight(["file-a", "file-b", "file-c"]);
}

async function matchingIds(query: MediaFileFilters & MediaFileSorting): Promise<string[]> {
	// A stable order keeps filter assertions about membership, not about the
	// repository's default newest-first sort. A sort test overrides it.
	const page = await mediaRepository.findPage({ sortBy: "fileName", sortOrder: "asc", ...query, limit: 50 });

	return page.data.map((file) => file.id);
}

/**
 * The exact where/order the media-file page sends for one filter set, rendered
 * as EXPLAIN output: the real query map through the same parser and tiebreaker
 * `findPageWithQueryMap`/`findOffsetPage` apply.
 *
 * Bind values are passed through with their real types: EXPLAIN plans the
 * statement for the bound values, so stringifying a numeric flag would show a
 * plan the page never gets.
 */
function filterPlan(query: MediaFileFilters & MediaFileSorting): string {
	const where = buildWhereConditions(query, mediaFileQueryMap.filters);
	const orderBy = buildOrderBy(undefined, mediaFileQueryMap.orderBy, mediaFileQueryMap.defaults);
	if (!orderBy) throw new Error("The media file query map has no default order");
	const ordered = withTiebreaker(orderBy, schema.mediaFiles.id, resolveSortOrder(undefined, mediaFileQueryMap.defaults));
	const built = db.client().select({ id: schema.mediaFiles.id }).from(schema.mediaFiles).where(where).orderBy(ordered).limit(50).toSQL();

	return db
		.sqlite()
		.query(`EXPLAIN QUERY PLAN ${built.sql}`)
		.all(...bindableValues(built.params))
		.map((row) => String((row as { detail: unknown }).detail))
		.join(" ");
}

/** Drizzle types bind values as `unknown[]`; these statements bind only scalar SQLite values. */
function bindableValues(params: readonly unknown[]): Array<string | number | boolean | null> {
	return params.map((param) => {
		if (typeof param === "string" || typeof param === "number" || typeof param === "boolean" || param === null) return param;
		throw new Error(`Unsupported bind parameter: ${typeof param}`);
	});
}

describe("media file text and flag filters", () => {
	test("q finds a file by a literal part of its name", async () => {
		await seedFiles();

		expect(await matchingIds({ q: "bravo" })).toEqual(["file-b"]);
	});

	test("q finds a file by a literal part of its path", async () => {
		await seedFiles();

		expect(await matchingIds({ q: "/media/alpha" })).toEqual(["file-a"]);
	});

	test("q finds a file by its id", async () => {
		await seedFiles();

		expect(await matchingIds({ q: "file-c" })).toEqual(["file-c"]);
	});

	test("q matches edition, quality tag and source in addition to the name and path", async () => {
		await seedFiles();

		expect(await matchingIds({ q: "Director's" })).toEqual(["file-a"]);
		expect(await matchingIds({ q: "4K UHD" })).toEqual(["file-a"]);
		expect(await matchingIds({ q: "WEB-DL" })).toEqual(["file-b"]);
	});

	test("fileName applies the same wide search as q", async () => {
		await seedFiles();

		expect(await matchingIds({ fileName: "4K UHD" })).toEqual(["file-a"]);
		expect(await matchingIds({ fileName: "WEB-DL" })).toEqual(["file-b"]);
	});

	test("q and fileName match edition, quality tag and source case-insensitively", async () => {
		await seedFiles();

		expect(await matchingIds({ q: "director's cut" })).toEqual(["file-a"]);
		expect(await matchingIds({ q: "bluray" })).toEqual(["file-a"]);
		expect(await matchingIds({ fileName: "4k uhd" })).toEqual(["file-a"]);
		expect(await matchingIds({ fileName: "web-dl" })).toEqual(["file-b"]);
	});

	test("q returns no file when no column contains the term", async () => {
		await seedFiles();

		expect(await matchingIds({ q: "no-such-edition-or-source" })).toEqual([]);
	});

	test("q combines with exact filters using AND", async () => {
		await seedFiles();

		expect(await matchingIds({ q: "1080p", available: false })).toEqual(["file-b"]);
		expect(await matchingIds({ q: "1080p", available: true })).toEqual([]);
	});

	test("available returns only files the scanner left enabled", async () => {
		await seedFiles();

		expect(await matchingIds({ available: "false" })).toEqual(["file-b"]);
		expect(await matchingIds({ available: true })).toEqual(["file-a", "file-c"]);
	});

	test("isDefault and isEnabled accept explicit boolean strings", async () => {
		await seedFiles();

		expect(await matchingIds({ isDefault: true })).toEqual(["file-a"]);
		expect(await matchingIds({ isDefault: "false" })).toEqual(["file-b", "file-c"]);
		expect(await matchingIds({ isEnabled: "false" })).toEqual(["file-b"]);
	});
});

describe("media file flag filter plans", () => {
	/**
	 * A catalog-sized population for the flag plans: the partial index is only
	 * preferred over the broad created-at index when the rare subset is rare.
	 * `ANALYZE` gives the planner the statistics production maintenance does.
	 */
	async function seedFlagVolume(): Promise<void> {
		await seedFiles();
		const client = db.client();
		const [base] = await client
			.select({ movieId: schema.mediaFiles.movieId, metadataId: schema.mediaFiles.metadataId })
			.from(schema.mediaFiles)
			.limit(1);
		if (!base?.movieId) throw new Error("The flag fixtures were not seeded");
		await client.insert(schema.mediaFiles).values(
			Array.from({ length: 500 }, (_, index) => ({
				libraryId: LIBRARY_ID,
				metadataId: base.metadataId,
				movieId: base.movieId,
				filePath: `/media/flag-volume-${index}.mkv`,
				fileName: `flag-volume-${index}.mkv`,
				isDefault: false,
				isEnabled: true,
				createdAt: new Date(Date.UTC(2024, 5, 1) + index * 1000),
			})),
		);
		db.sqlite().run("ANALYZE");
	}

	// The rare-value filters are the reason the partial indexes exist: the page
	// must read them, not walk the broad created-at index to the LIMIT. These
	// build the real page statement, so a filter that stops matching its index
	// predicate fails here instead of only in a hand-written SQL copy.
	test("the default filter reads the default partial index instead of walking created-at", async () => {
		await seedFlagVolume();

		const plan = filterPlan({ isDefault: true });

		expect(plan).toContain("media_files_default_created_idx");
		expect(plan).not.toContain("media_files_created_at_id_idx");
	});

	test("the disabled filter reads the disabled partial index instead of walking created-at", async () => {
		await seedFlagVolume();

		const plan = filterPlan({ isEnabled: false });

		expect(plan).toContain("media_files_disabled_created_idx");
		expect(plan).not.toContain("media_files_created_at_id_idx");
	});
});

describe("media file range and format filters", () => {
	test("size bounds include their end values", async () => {
		await seedFiles();

		expect(await matchingIds({ sizeFrom: 2_000 })).toEqual(["file-b", "file-c"]);
		expect(await matchingIds({ sizeTo: 1_000 })).toEqual(["file-a"]);
	});

	test("duration bounds include their end values", async () => {
		await seedFiles();

		expect(await matchingIds({ durationFrom: 200 })).toEqual(["file-b", "file-c"]);
		expect(await matchingIds({ durationTo: 100 })).toEqual(["file-a"]);
	});

	test("bitrate bounds include their end values", async () => {
		await seedFiles();

		expect(await matchingIds({ bitrateFrom: 2_000 })).toEqual(["file-b", "file-c"]);
		expect(await matchingIds({ bitrateTo: 1_000 })).toEqual(["file-a"]);
	});

	test("formatName matches a substring of a container list", async () => {
		await seedFiles();

		expect(await matchingIds({ formatName: "matroska" })).toEqual(["file-a", "file-c"]);
		expect(await matchingIds({ formatName: "mp4" })).toEqual(["file-b"]);
	});

	test("addedFrom and addedTo bound the created-at timestamp", async () => {
		await seedFiles();

		expect(await matchingIds({ addedFrom: "2024-02-01T00:00:00Z" })).toEqual(["file-b", "file-c"]);
		expect(await matchingIds({ addedTo: "2024-02-01T00:00:00Z" })).toEqual(["file-a"]);
	});
});

describe("media file technical filters", () => {
	test("resolution matches canonical labels and aliases by video-stream height", async () => {
		await seedFiles();

		expect(await matchingIds({ resolution: "2160p" })).toEqual(["file-b"]);
		expect(await matchingIds({ resolution: "4k" })).toEqual(["file-b"]);
		expect(await matchingIds({ resolution: "1080i" })).toEqual(["file-a"]);
		expect(await matchingIds({ resolution: "720p" })).toEqual(["file-c"]);
	});

	test("an unknown resolution matches no file", async () => {
		await seedFiles();

		expect(await matchingIds({ resolution: "9999p" })).toEqual([]);
	});

	test("hdr distinguishes SDR, HDR10, HLG and Dolby Vision files", async () => {
		await seedFiles();

		expect(await matchingIds({ hdr: "none" })).toEqual(["file-a"]);
		expect(await matchingIds({ hdr: "false" })).toEqual(["file-a"]);
		expect(await matchingIds({ hdr: "any" })).toEqual(["file-b", "file-c"]);
		expect(await matchingIds({ hdr: "hdr10" })).toEqual(["file-b"]);
		expect(await matchingIds({ hdr: "hlg" })).toEqual(["file-c"]);
		expect(await matchingIds({ hdr: "dolby_vision" })).toEqual(["file-c"]);
	});

	test("an unknown hdr token matches no file", async () => {
		await seedFiles();

		expect(await matchingIds({ hdr: "fancy" })).toEqual([]);
	});

	test("videoCodec accepts common codec aliases", async () => {
		await seedFiles();

		expect(await matchingIds({ videoCodec: "avc" })).toEqual(["file-a"]);
		expect(await matchingIds({ videoCodec: "h265" })).toEqual(["file-b"]);
		expect(await matchingIds({ videoCodec: "vp9" })).toEqual(["file-c"]);
	});

	test("audioCodec accepts common codec aliases", async () => {
		await seedFiles();

		expect(await matchingIds({ audioCodec: "aac" })).toEqual(["file-a"]);
		expect(await matchingIds({ audioCodec: "ddp" })).toEqual(["file-b"]);
		expect(await matchingIds({ audioCodec: "opus" })).toEqual(["file-c"]);
	});

	test("audioLanguage matches two- and three-letter codes", async () => {
		await seedFiles();

		expect(await matchingIds({ audioLanguage: "en" })).toEqual(["file-a"]);
		expect(await matchingIds({ audioLanguage: "deu" })).toEqual(["file-b"]);
		expect(await matchingIds({ audioLanguage: "en,de" })).toEqual(["file-a", "file-b"]);
	});

	test("subtitleLanguage matches two- and three-letter codes", async () => {
		await seedFiles();

		expect(await matchingIds({ subtitleLanguage: "de" })).toEqual(["file-b"]);
		expect(await matchingIds({ subtitleLanguage: "eng,fra" })).toEqual(["file-a", "file-c"]);
	});
});

describe("media file sorting", () => {
	test("duration sorting orders files by seconds", async () => {
		await seedFiles();

		expect(await matchingIds({ sortBy: "duration", sortOrder: "asc" })).toEqual(["file-a", "file-b", "file-c"]);
		expect(await matchingIds({ sortBy: "duration", sortOrder: "desc" })).toEqual(["file-c", "file-b", "file-a"]);
	});

	test("bitRate sorting orders files by bits per second", async () => {
		await seedFiles();

		expect(await matchingIds({ sortBy: "bitRate", sortOrder: "asc" })).toEqual(["file-a", "file-b", "file-c"]);
		expect(await matchingIds({ sortBy: "bitRate", sortOrder: "desc" })).toEqual(["file-c", "file-b", "file-a"]);
	});

	test("resolution sorting orders files by default video-stream height", async () => {
		await seedFiles();

		expect(await matchingIds({ sortBy: "resolution", sortOrder: "asc" })).toEqual(["file-c", "file-a", "file-b"]);
		expect(await matchingIds({ sortBy: "resolution", sortOrder: "desc" })).toEqual(["file-b", "file-a", "file-c"]);
	});

	test("resolution follows the default stream when a file has several", async () => {
		await seedFiles();
		await db
			.client()
			.insert(schema.mediaFileVideoStreams)
			.values([
				{ mediaFileId: "file-c", index: 1, codecName: "h264", width: 854, height: 480, isDefault: false },
				{ mediaFileId: "file-c", index: 2, codecName: "h264", width: 1920, height: 1080, isDefault: true },
			]);
		await refreshDefaultVideoHeight(["file-c"]);

		expect(await matchingIds({ resolution: "1080p" })).toEqual(["file-a", "file-c"]);
		expect(await matchingIds({ sortBy: "resolution", sortOrder: "asc" })).toEqual(["file-a", "file-c", "file-b"]);
	});
});
