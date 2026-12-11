import { describe, expect, test } from "bun:test";
import { computePlaybackProgress, computeSmartPlay } from "./playback-progress.aggregator";

const animeSeries = {
	metadata: { type: "tv_show", numberingMode: "absolute" },
	mediaFiles: ["ep-1", "ep-2", "ep-3", "ep-4"].map((episodeId) => ({
		id: `file-${episodeId.slice(-1)}`,
		movieId: null,
		episodeId,
		isDefault: false,
		updatedAt: new Date("2026-01-01T00:00:00Z"),
	})),
	progressRows: [
		{
			mediaFileId: "file-1",
			episodeId: "ep-1",
			position: 1200,
			duration: 1200,
			completed: true,
			updatedAt: new Date("2026-01-02T00:00:00Z"),
		},
	],
	seasons: [{ id: "season-1", seasonNumber: 1 }],
	episodes: [
		{ id: "ep-1", seasonId: "season-1", episodeNumber: 1, absoluteNumber: 4, episodeType: "regular" },
		{ id: "ep-2", seasonId: "season-1", episodeNumber: 2, absoluteNumber: 3, episodeType: "regular" },
		{ id: "ep-3", seasonId: "season-1", episodeNumber: 3, absoluteNumber: 2, episodeType: "regular" },
		{ id: "ep-4", seasonId: "season-1", episodeNumber: 4, absoluteNumber: 1, episodeType: "regular" },
	],
};

describe("computePlaybackProgress", () => {
	test("movie: derives status from the newest progress row and fills fileProgress", () => {
		const result = computePlaybackProgress({
			metadata: { type: "movie" },
			mediaFiles: [{ id: "file-1", movieId: "movie-1", episodeId: null }],
			progressRows: [
				{ mediaFileId: "file-1", position: 600, duration: 1200, completed: false, updatedAt: new Date("2026-01-02T00:00:00Z") },
			],
			episodes: [],
		});

		expect(result.status).toBe("in_progress");
		expect(result.progress).toMatchObject({ mediaFileId: "file-1" });
		expect(result.fileProgress["file-1"]?.status).toBe("in_progress");
		expect(result.completedEpisodes).toBe(0);
		expect(result.totalEpisodes).toBe(0);
		expect(result.episodes).toEqual({});
	});

	test("tv: aggregates per-episode statuses and counts completed regular episodes", () => {
		const result = computePlaybackProgress({
			metadata: { type: "tv_show" },
			mediaFiles: [
				{ id: "file-1", movieId: null, episodeId: "ep-1" },
				{ id: "file-2", movieId: null, episodeId: "ep-2" },
			],
			progressRows: [
				{ mediaFileId: "file-1", position: 1200, duration: 1200, completed: true, updatedAt: new Date("2026-01-01T00:00:00Z") },
				{ mediaFileId: "file-2", position: 300, duration: 1200, completed: false, updatedAt: new Date("2026-01-02T00:00:00Z") },
			],
			episodes: [{ id: "ep-1" }, { id: "ep-2" }],
		});

		expect(result.status).toBe("in_progress");
		expect(result.completedEpisodes).toBe(1);
		expect(result.totalEpisodes).toBe(2);
		expect(result.episodes["ep-1"]?.status).toBe("watched");
		expect(result.episodes["ep-2"]?.status).toBe("in_progress");
	});

	test("tv: reports watched only when every playable regular episode is watched", () => {
		const progressRows = [{ mediaFileId: "file-1", position: 1200, duration: 1200, completed: true, updatedAt: new Date() }];
		const allWatched = computePlaybackProgress({
			metadata: { type: "tv_show" },
			mediaFiles: [{ id: "file-1", movieId: null, episodeId: "ep-1" }],
			progressRows,
			episodes: [{ id: "ep-1" }],
		});
		expect(allWatched.status).toBe("watched");

		const withSpecial = computePlaybackProgress({
			metadata: { type: "tv_show" },
			mediaFiles: [{ id: "file-1", movieId: null, episodeId: "ep-1" }],
			progressRows,
			episodes: [{ id: "ep-1" }, { id: "ep-special", episodeType: "special" }],
		});
		expect(withSpecial.status).toBe("watched");
		expect(withSpecial.totalEpisodes).toBe(1);
	});

	test("tv: unwatched when there is no progress at all", () => {
		const result = computePlaybackProgress({
			metadata: { type: "tv_show" },
			mediaFiles: [{ id: "file-1", movieId: null, episodeId: "ep-1" }],
			progressRows: [],
			episodes: [{ id: "ep-1" }],
		});

		expect(result.status).toBe("unwatched");
		expect(result.totalEpisodes).toBe(1);
	});
});

describe("computeSmartPlay", () => {
	test("movie: continues in-progress playback", () => {
		const result = computeSmartPlay({
			metadata: { type: "movie" },
			mediaFiles: [{ id: "file-1", movieId: "movie-1", episodeId: null, isDefault: false, updatedAt: new Date(1000) }],
			progressRows: [{ mediaFileId: "file-1", position: 300, completed: false, updatedAt: new Date(2000) }],
			episodes: [],
		});

		expect(result.suggestion).toMatchObject({ type: "continue", mediaFileId: "file-1" });
	});

	test("movie: suggests the default file when there is no progress", () => {
		const result = computeSmartPlay({
			metadata: { type: "movie" },
			mediaFiles: [
				{ id: "file-1", movieId: "movie-1", episodeId: null, isDefault: false, updatedAt: new Date(5000) },
				{ id: "file-2", movieId: "movie-1", episodeId: null, isDefault: true, updatedAt: new Date(1000) },
			],
			progressRows: [],
			episodes: [],
		});

		expect(result.suggestion).toMatchObject({ type: "new", mediaFileId: "file-2" });
	});

	test("tv: returns null suggestion without seasons", () => {
		const result = computeSmartPlay({
			metadata: { type: "tv_show" },
			mediaFiles: [{ id: "file-1", movieId: null, episodeId: "ep-1", isDefault: true, updatedAt: new Date() }],
			progressRows: [],
			episodes: [{ id: "ep-1", seasonId: "season-1", episodeNumber: 1 }],
		});

		expect(result.suggestion).toBeNull();
	});

	test("tv: starts from the first season even when episode numbers overlap seasons", () => {
		const result = computeSmartPlay({
			metadata: { type: "tv_show" },
			mediaFiles: [
				{ id: "file-s1e5", movieId: null, episodeId: "ep-s1e5", isDefault: true, updatedAt: new Date(1000) },
				{ id: "file-s2e1", movieId: null, episodeId: "ep-s2e1", isDefault: true, updatedAt: new Date(1000) },
			],
			progressRows: [],
			seasons: [
				{ id: "season-1", seasonNumber: 1 },
				{ id: "season-2", seasonNumber: 2 },
			],
			episodes: [
				{ id: "ep-s1e5", seasonId: "season-1", episodeNumber: 5, episodeType: "regular" },
				{ id: "ep-s2e1", seasonId: "season-2", episodeNumber: 1, episodeType: "regular" },
			],
		});

		expect(result.suggestion).toMatchObject({ type: "new", mediaFileId: "file-s1e5" });
	});

	test("tv: recommends the next episode after a completed one", () => {
		const result = computeSmartPlay({
			metadata: { type: "tv_show" },
			mediaFiles: [
				{ id: "file-1", movieId: null, episodeId: "ep-1", isDefault: true, updatedAt: new Date(1000) },
				{ id: "file-2", movieId: null, episodeId: "ep-2", isDefault: true, updatedAt: new Date(1000) },
			],
			progressRows: [{ mediaFileId: "file-1", episodeId: "ep-1", position: 1200, completed: true, updatedAt: new Date(2000) }],
			seasons: [{ id: "season-1", seasonNumber: 1 }],
			episodes: [
				{ id: "ep-1", seasonId: "season-1", episodeNumber: 1, episodeType: "regular" },
				{ id: "ep-2", seasonId: "season-1", episodeNumber: 2, episodeType: "regular" },
			],
		});

		expect(result.suggestion).toMatchObject({ type: "next_episode", mediaFileId: "file-2" });
	});
});

describe("computeSmartPlay specials policy", () => {
	const series = {
		metadata: { type: "tv_show" },
		mediaFiles: [
			{ id: "file-special", movieId: null, episodeId: "ep-special", isDefault: false, updatedAt: new Date(1000) },
			{ id: "file-1", movieId: null, episodeId: "ep-1", isDefault: false, updatedAt: new Date(1000) },
		],
		progressRows: [],
		seasons: [
			{ id: "season-0", seasonNumber: 0 },
			{ id: "season-1", seasonNumber: 1 },
		],
		episodes: [
			{ id: "ep-special", seasonId: "season-0", episodeNumber: 1, episodeType: "special" },
			{ id: "ep-1", seasonId: "season-1", episodeNumber: 1, episodeType: "regular" },
		],
	};

	test("starts with the first regular episode under the default separate policy", () => {
		expect(computeSmartPlay(series)).toMatchObject({ suggestion: { type: "new", mediaFileId: "file-1" }, specialsCount: 1 });
	});

	test("starts with season 0 under the seasonZero policy", () => {
		expect(computeSmartPlay(series, { specialsPolicy: "seasonZero" })).toMatchObject({
			suggestion: { type: "new", mediaFileId: "file-special", seasonNumber: 0 },
			specialsCount: 1,
		});
	});

	test("keeps specials out of next up but counts them under the hidden policy", () => {
		expect(computeSmartPlay(series, { specialsPolicy: "hidden" })).toMatchObject({
			suggestion: { type: "new", mediaFileId: "file-1" },
			specialsCount: 1,
		});
	});

	test("orders a played special before its following regular episode under seasonZero", () => {
		const result = computeSmartPlay(
			{
				...series,
				progressRows: [
					{
						mediaFileId: "file-special",
						episodeId: "ep-special",
						position: 1200,
						duration: 1200,
						completed: true,
						updatedAt: new Date(2000),
					},
				],
			},
			{ specialsPolicy: "seasonZero" },
		);

		expect(result.suggestion).toMatchObject({ type: "next_episode", mediaFileId: "file-1" });
	});
});

describe("computeSmartPlay next-up rules", () => {
	const day = "2026-03-10T00:00:00.000Z";
	const series = {
		metadata: { type: "tv_show" },
		mediaFiles: [
			{ id: "file-1", movieId: null, episodeId: "ep-1", isDefault: false, updatedAt: new Date(day) },
			{ id: "file-2", movieId: null, episodeId: "ep-2", isDefault: false, updatedAt: new Date(day) },
			{ id: "file-3", movieId: null, episodeId: "ep-3", isDefault: false, updatedAt: new Date(day) },
			{ id: "file-4", movieId: null, episodeId: "ep-4", isDefault: false, updatedAt: new Date(day) },
		],
		progressRows: [
			{
				mediaFileId: "file-1",
				episodeId: "ep-1",
				position: 1200,
				completed: true,
				updatedAt: new Date("2026-03-01T00:00:00.000Z"),
			},
		],
		seasons: [{ id: "season-1", seasonNumber: 1 }],
		episodes: ["ep-1", "ep-2", "ep-3", "ep-4"].map((id) => ({
			id,
			seasonId: "season-1",
			episodeNumber: Number(id.at(-1)),
			episodeType: "regular",
		})),
	};
	const options = { metadataId: "meta-1", now: new Date(day) };

	test("suggests the next episode when no rule applies", () => {
		expect(computeSmartPlay(series, options).suggestion).toMatchObject({ type: "next_episode", mediaFileId: "file-2" });
	});

	test("suppresses Next Up for a rejected series and restores it on removal", () => {
		const rejected = { rejectedSeriesIds: ["meta-1"], maxAgeDays: null, rewatchSeriesIds: [] };
		expect(computeSmartPlay(series, { ...options, nextUpRules: rejected })).toEqual({ suggestion: null, specialsCount: 0 });
		expect(computeSmartPlay(series, { ...options, nextUpRules: { ...rejected, rejectedSeriesIds: [] } }).suggestion).toMatchObject({
			type: "next_episode",
			mediaFileId: "file-2",
		});
	});

	test("accepts progress exactly at the days-back boundary and drops older progress", () => {
		const rules = { rejectedSeriesIds: [], maxAgeDays: 9, rewatchSeriesIds: [] };
		expect(computeSmartPlay(series, { ...options, nextUpRules: rules }).suggestion).toMatchObject({
			type: "next_episode",
			mediaFileId: "file-2",
		});

		expect(computeSmartPlay(series, { ...options, nextUpRules: { ...rules, maxAgeDays: 8 } }).suggestion).toMatchObject({
			type: "new",
			mediaFileId: "file-1",
		});
	});

	test("offers the next episode after a completed series marked for rewatch", () => {
		const rewatched = {
			...series,
			progressRows: [
				{ mediaFileId: "file-1", episodeId: "ep-1", position: 1200, completed: true, updatedAt: new Date("2026-01-01T00:00:00Z") },
				{ mediaFileId: "file-2", episodeId: "ep-2", position: 1200, completed: true, updatedAt: new Date("2026-01-02T00:00:00Z") },
				{
					mediaFileId: "file-3",
					episodeId: "ep-3",
					position: 1200,
					completed: true,
					updatedAt: new Date("2026-01-04T00:00:00Z"),
				},
				{ mediaFileId: "file-4", episodeId: "ep-4", position: 1200, completed: true, updatedAt: new Date("2026-01-03T00:00:00Z") },
			],
		};
		const rules = { rejectedSeriesIds: [], maxAgeDays: 7, rewatchSeriesIds: [] };

		expect(computeSmartPlay(rewatched, { ...options, nextUpRules: rules }).suggestion).toMatchObject({
			type: "new",
			mediaFileId: "file-1",
		});
		expect(computeSmartPlay(rewatched, { ...options, nextUpRules: { ...rules, rewatchSeriesIds: ["meta-1"] } }).suggestion).toMatchObject({
			type: "next_episode",
			mediaFileId: "file-4",
		});
	});
});

describe("computeSmartPlay display metadata", () => {
	test("tv: labels the next episode with its season, number, title, series and year", () => {
		const result = computeSmartPlay({
			metadata: { type: "tv_show", title: "Example Show", releaseDate: "2026-03-04" },
			mediaFiles: [
				{ id: "file-1", movieId: null, episodeId: "ep-1", isDefault: true, updatedAt: new Date(1000) },
				{ id: "file-2", movieId: null, episodeId: "ep-2", isDefault: true, updatedAt: new Date(1000) },
			],
			progressRows: [{ mediaFileId: "file-1", episodeId: "ep-1", position: 1200, completed: true, updatedAt: new Date(2000) }],
			seasons: [{ id: "season-2", seasonNumber: 2 }],
			episodes: [
				{ id: "ep-1", seasonId: "season-2", episodeNumber: 4, title: "Winter Is Here", episodeType: "regular" },
				{ id: "ep-2", seasonId: "season-2", episodeNumber: 5, title: "The Long Night", episodeType: "regular" },
			],
		});

		expect(result.suggestion).toMatchObject({
			type: "next_episode",
			mediaFileId: "file-2",
			seasonNumber: 2,
			episodeNumber: 5,
			episodeTitle: "The Long Night",
			seriesTitle: "Example Show",
			year: 2026,
		});
	});

	test("tv: leaves the episode title absent when the episode has none", () => {
		const result = computeSmartPlay({
			metadata: { type: "tv_show", title: "Example Show", releaseDate: "2026-03-04" },
			mediaFiles: [
				{ id: "file-1", movieId: null, episodeId: "ep-1", isDefault: true, updatedAt: new Date(1000) },
				{ id: "file-2", movieId: null, episodeId: "ep-2", isDefault: true, updatedAt: new Date(1000) },
			],
			progressRows: [{ mediaFileId: "file-1", episodeId: "ep-1", position: 1200, completed: true, updatedAt: new Date(2000) }],
			seasons: [{ id: "season-1", seasonNumber: 1 }],
			episodes: [
				{ id: "ep-1", seasonId: "season-1", episodeNumber: 1, title: "Pilot", episodeType: "regular" },
				{ id: "ep-2", seasonId: "season-1", episodeNumber: 2, title: null, episodeType: "regular" },
			],
		});

		expect(result.suggestion).toMatchObject({
			type: "next_episode",
			mediaFileId: "file-2",
			seasonNumber: 1,
			episodeNumber: 2,
			seriesTitle: "Example Show",
			year: 2026,
		});
		expect(result.suggestion?.episodeTitle).toBeUndefined();
	});

	test("movie: labels a new suggestion with the title and release year", () => {
		const result = computeSmartPlay({
			metadata: { type: "movie", title: "Heat", releaseDate: "1995-12-15" },
			mediaFiles: [{ id: "file-1", movieId: "movie-1", episodeId: null, isDefault: true, updatedAt: new Date(1000) }],
			progressRows: [],
			episodes: [],
		});

		expect(result.suggestion).toMatchObject({
			type: "new",
			mediaFileId: "file-1",
			seriesTitle: "Heat",
			year: 1995,
		});
		expect(result.suggestion?.episodeTitle).toBeUndefined();
	});
});

describe("computeSmartPlay episode order", () => {
	test("airing follows season and episode numbers", () => {
		const result = computeSmartPlay(animeSeries, { episodeOrder: { mode: "airing", episodeIds: [] } });

		expect(result.suggestion).toMatchObject({ type: "next_episode", mediaFileId: "file-2" });
	});

	test("dvd follows the stored season and episode numbers", () => {
		const result = computeSmartPlay(animeSeries, { episodeOrder: { mode: "dvd", episodeIds: [] } });

		expect(result.suggestion).toMatchObject({ type: "next_episode", mediaFileId: "file-2" });
	});

	test("absolute next up follows absolute number, not season number", () => {
		const result = computeSmartPlay(animeSeries, { episodeOrder: { mode: "absolute", episodeIds: [] } });

		expect(result.suggestion).toMatchObject({ type: "next_episode", mediaFileId: "file-4" });
	});

	test("absolute order resumes the next absolute number after the watched one", () => {
		const result = computeSmartPlay(
			{
				...animeSeries,
				progressRows: [
					{
						mediaFileId: "file-4",
						episodeId: "ep-4",
						position: 1200,
						duration: 1200,
						completed: true,
						updatedAt: new Date("2026-01-02T00:00:00Z"),
					},
				],
			},
			{ episodeOrder: { mode: "absolute", episodeIds: [] } },
		);

		expect(result.suggestion).toMatchObject({ type: "next_episode", mediaFileId: "file-3" });
	});

	test("manual order decides the next episode after the watched one", () => {
		const result = computeSmartPlay(animeSeries, { episodeOrder: { mode: "manual", episodeIds: ["ep-1", "ep-4", "ep-2", "ep-3"] } });

		expect(result.suggestion).toMatchObject({ type: "next_episode", mediaFileId: "file-4" });
	});

	test("an unconfigured absolute-numbered anime keeps its numbering behavior", () => {
		const result = computeSmartPlay(animeSeries);

		expect(result.suggestion).toMatchObject({ type: "next_episode", mediaFileId: "file-4" });
	});
});
