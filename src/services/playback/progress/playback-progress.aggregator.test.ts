import { describe, expect, test } from "bun:test";

import { computeCoreProgress, computePlaybackOverview, computePlaybackProgress, computeSmartPlay } from "./playback-progress.aggregator";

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

describe("computePlaybackProgress resume positions", () => {
	test("movie: carries the resume position on the aggregate and the per-file status", () => {
		const result = computePlaybackProgress({
			metadata: { type: "movie" },
			mediaFiles: [{ id: "file-1", movieId: "movie-1", episodeId: null }],
			progressRows: [
				{ mediaFileId: "file-1", position: 600, duration: 1200, completed: false, updatedAt: new Date("2026-01-02T00:00:00Z") },
			],
			episodes: [],
		});

		expect(result.resumePositionSeconds).toBe(600);
		expect(result.fileProgress["file-1"]?.resumePositionSeconds).toBe(600);
	});

	test("tv: keeps the series aggregate without a resume target and fills per-file and per-episode resume positions", () => {
		const result = computePlaybackProgress({
			metadata: { type: "tv_show" },
			mediaFiles: [
				{ id: "file-1", movieId: null, episodeId: "ep-1" },
				{ id: "file-2", movieId: null, episodeId: "ep-2" },
			],
			progressRows: [
				{
					mediaFileId: "file-1",
					episodeId: "ep-1",
					position: 1200,
					duration: 1200,
					completed: true,
					updatedAt: new Date("2026-01-02T00:00:00Z"),
				},
				{
					mediaFileId: "file-2",
					episodeId: "ep-2",
					position: 300,
					duration: 1200,
					completed: false,
					updatedAt: new Date("2026-01-03T00:00:00Z"),
				},
			],
			episodes: [{ id: "ep-1" }, { id: "ep-2" }, { id: "ep-3" }],
		});

		expect(result.resumePositionSeconds).toBeNull();
		expect(result.fileProgress["file-1"]?.resumePositionSeconds).toBeNull();
		expect(result.fileProgress["file-2"]?.resumePositionSeconds).toBe(300);
		expect(result.episodes["ep-1"]?.resumePositionSeconds).toBeNull();
		expect(result.episodes["ep-2"]?.resumePositionSeconds).toBe(300);
		expect(result.episodes["ep-3"]?.resumePositionSeconds).toBeNull();
	});

	test("tv: reports null resume positions for completed and near-end items", () => {
		const result = computePlaybackProgress({
			metadata: { type: "tv_show" },
			mediaFiles: [
				{ id: "file-completed", movieId: null, episodeId: "ep-1" },
				{ id: "file-near-end", movieId: null, episodeId: "ep-2" },
			],
			progressRows: [
				{
					mediaFileId: "file-completed",
					episodeId: "ep-1",
					position: 600,
					duration: 1200,
					completed: true,
					updatedAt: new Date("2026-01-02T00:00:00Z"),
				},
				{
					mediaFileId: "file-near-end",
					episodeId: "ep-2",
					position: 1080,
					duration: 1200,
					completed: false,
					updatedAt: new Date("2026-01-03T00:00:00Z"),
				},
			],
			episodes: [{ id: "ep-1" }, { id: "ep-2" }],
		});

		expect(result.fileProgress["file-completed"]?.resumePositionSeconds).toBeNull();
		expect(result.fileProgress["file-near-end"]?.resumePositionSeconds).toBeNull();
		expect(result.episodes["ep-1"]?.resumePositionSeconds).toBeNull();
		expect(result.episodes["ep-2"]?.resumePositionSeconds).toBeNull();
	});
});

describe("computePlaybackProgress saved-row normalization", () => {
	test("normalizes each saved row: absent and null durations become 0, timestamps become ISO strings", () => {
		const result = computePlaybackProgress({
			metadata: { type: "movie" },
			mediaFiles: [],
			progressRows: [
				{ mediaFileId: "file-a", position: 100, completed: false, updatedAt: new Date("2026-01-02T03:04:05+02:00") },
				{ mediaFileId: "file-b", position: 0, duration: null, completed: false, updatedAt: new Date("2026-01-02T03:04:05.123Z") },
				{ mediaFileId: "file-c", position: 600, duration: 0, completed: true, updatedAt: new Date(0) },
				{ mediaFileId: "file-d", position: 250, duration: 1200, completed: false, updatedAt: new Date("2026-01-02T03:04:05.000Z") },
			],
			episodes: [],
		});

		expect(result.fileProgress).toEqual({
			"file-a": {
				status: "in_progress",
				progress: { mediaFileId: "file-a", position: 100, duration: 0, completed: false, updatedAt: "2026-01-02T01:04:05.000Z" },
				resumePositionSeconds: 100,
			},
			"file-b": {
				status: "unwatched",
				progress: { mediaFileId: "file-b", position: 0, duration: 0, completed: false, updatedAt: "2026-01-02T03:04:05.123Z" },
				resumePositionSeconds: null,
			},
			"file-c": {
				status: "watched",
				progress: { mediaFileId: "file-c", position: 600, duration: 0, completed: true, updatedAt: "1970-01-01T00:00:00.000Z" },
				resumePositionSeconds: null,
			},
			"file-d": {
				status: "in_progress",
				progress: { mediaFileId: "file-d", position: 250, duration: 1200, completed: false, updatedAt: "2026-01-02T03:04:05.000Z" },
				resumePositionSeconds: 250,
			},
		});
	});

	test("core: normalizes an absent duration to 0 and the timestamp to an ISO string", () => {
		const result = computeCoreProgress({
			metadata: { type: "movie" },
			mediaFiles: [{ id: "file-1", movieId: "movie-1", episodeId: null }],
			progressRows: [{ mediaFileId: "file-1", position: 100, completed: false, updatedAt: new Date("2026-01-02T03:04:05+02:00") }],
			episodes: [],
		});

		expect(result.progress).toEqual({
			mediaFileId: "file-1",
			position: 100,
			duration: 0,
			completed: false,
			updatedAt: "2026-01-02T01:04:05.000Z",
		});
		expect(result.resumePositionSeconds).toBe(100);
	});
});

describe("computeCoreProgress", () => {
	test("movie: derives status from the newest progress row without the fileProgress fragment", () => {
		const result = computeCoreProgress({
			metadata: { type: "movie" },
			mediaFiles: [{ id: "file-1", movieId: "movie-1", episodeId: null }],
			progressRows: [
				{ mediaFileId: "file-1", position: 600, duration: 1200, completed: false, updatedAt: new Date("2026-01-02T00:00:00Z") },
			],
			episodes: [],
		});

		expect(result).toEqual({
			status: "in_progress",
			progress: {
				mediaFileId: "file-1",
				position: 600,
				duration: 1200,
				completed: false,
				updatedAt: "2026-01-02T00:00:00.000Z",
			},
			resumePositionSeconds: 600,
			completedEpisodes: 0,
			totalEpisodes: 0,
			episodes: {},
		});
	});

	test("tv: keeps the updatedAt tie winner and the counts without the fileProgress fragment", () => {
		const result = computeCoreProgress({
			metadata: { type: "tv_show" },
			mediaFiles: [
				{ id: "file-a", movieId: null, episodeId: "ep-1" },
				{ id: "file-b", movieId: null, episodeId: "ep-1" },
				{ id: "file-c", movieId: null, episodeId: "ep-2" },
			],
			progressRows: [
				{
					mediaFileId: "file-a",
					episodeId: "ep-1",
					position: 1200,
					duration: 1200,
					completed: true,
					updatedAt: new Date("2026-01-03T00:00:00Z"),
				},
				{
					mediaFileId: "file-b",
					episodeId: "ep-1",
					position: 500,
					duration: 1200,
					completed: false,
					updatedAt: new Date("2026-01-03T00:00:00Z"),
				},
				{
					mediaFileId: "file-c",
					episodeId: "ep-2",
					position: 300,
					duration: 1200,
					completed: false,
					updatedAt: new Date("2026-01-04T00:00:00Z"),
				},
			],
			episodes: [{ id: "ep-1" }, { id: "ep-2" }, { id: "ep-3" }],
		});

		expect(result).toEqual({
			status: "in_progress",
			progress: null,
			resumePositionSeconds: null,
			completedEpisodes: 1,
			totalEpisodes: 2,
			episodes: {
				"ep-1": {
					status: "watched",
					progress: expect.objectContaining({
						mediaFileId: "file-a",
						position: 1200,
						duration: 1200,
						completed: true,
						updatedAt: "2026-01-03T00:00:00.000Z",
					}),
					resumePositionSeconds: null,
				},
				"ep-2": {
					status: "in_progress",
					progress: expect.objectContaining({
						mediaFileId: "file-c",
						position: 300,
						duration: 1200,
						completed: false,
						updatedAt: "2026-01-04T00:00:00.000Z",
					}),
					resumePositionSeconds: 300,
				},
				"ep-3": { status: "unwatched", progress: null, resumePositionSeconds: null },
			},
		});
	});

	test("tv: unwatched with no progress rows and no fileProgress fragment", () => {
		const result = computeCoreProgress({
			metadata: { type: "tv_show" },
			mediaFiles: [{ id: "file-1", movieId: null, episodeId: "ep-1" }],
			progressRows: [],
			episodes: [{ id: "ep-1" }],
		});

		expect(result).toEqual({
			status: "unwatched",
			progress: null,
			resumePositionSeconds: null,
			completedEpisodes: 0,
			totalEpisodes: 1,
			episodes: { "ep-1": { status: "unwatched", progress: null, resumePositionSeconds: null } },
		});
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

const parityMeta = { type: "tv_show", title: "Example Show", releaseDate: "2026-03-04" };
const paritySeasons = [{ id: "season-1", seasonNumber: 1 }];
const parityEpisodes = [1, 2, 3, 4].map((n) => ({
	id: `ep-${n}`,
	seasonId: "season-1",
	episodeNumber: n,
	title: `Episode ${n}`,
	episodeType: "regular",
}));
const parityFiles = [1, 2, 3, 4].map((n) => ({
	id: `file-${n}`,
	movieId: null,
	episodeId: `ep-${n}`,
	isDefault: false,
	updatedAt: new Date("2026-01-01T00:00:00Z"),
}));

function completedParity(n: number, at: string) {
	return {
		mediaFileId: `file-${n}`,
		episodeId: `ep-${n}`,
		position: 1200,
		duration: 1200,
		completed: true,
		updatedAt: new Date(at),
	};
}

describe("computeSmartPlay suggestion parity for new and single-episode series", () => {
	test("starts a series with no progress at its first episode with full display fields", () => {
		const result = computeSmartPlay({
			metadata: parityMeta,
			mediaFiles: parityFiles,
			progressRows: [],
			seasons: paritySeasons,
			episodes: parityEpisodes,
		});

		expect(result).toEqual({
			suggestion: {
				type: "new",
				mediaFileId: "file-1",
				resumePositionSeconds: null,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeTitle: "Episode 1",
				seriesTitle: "Example Show",
				year: 2026,
			},
			specialsCount: 0,
		});
	});

	test("falls back to the first episode of a completed single-episode series", () => {
		const result = computeSmartPlay({
			metadata: parityMeta,
			mediaFiles: parityFiles.slice(0, 1),
			progressRows: [completedParity(1, "2026-01-02T00:00:00Z")],
			seasons: paritySeasons,
			episodes: parityEpisodes.slice(0, 1),
		});

		expect(result).toEqual({
			suggestion: {
				type: "new",
				mediaFileId: "file-1",
				resumePositionSeconds: null,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeTitle: "Episode 1",
				seriesTitle: "Example Show",
				year: 2026,
			},
			specialsCount: 0,
		});
	});
});

describe("computeSmartPlay parity for progress and same-timestamp ties", () => {
	test("resumes the in-progress episode with its display fields", () => {
		const result = computeSmartPlay({
			metadata: parityMeta,
			mediaFiles: parityFiles,
			progressRows: [
				completedParity(1, "2026-01-02T00:00:00Z"),
				{
					mediaFileId: "file-2",
					episodeId: "ep-2",
					position: 500,
					duration: 1200,
					completed: false,
					updatedAt: new Date("2026-01-03T00:00:00Z"),
				},
			],
			seasons: paritySeasons,
			episodes: parityEpisodes,
		});

		expect(result).toEqual({
			suggestion: {
				type: "continue",
				mediaFileId: "file-2",
				resumePositionSeconds: 500,
				seasonNumber: 1,
				episodeNumber: 2,
				episodeTitle: "Episode 2",
				seriesTitle: "Example Show",
				year: 2026,
			},
			specialsCount: 0,
		});
	});

	test("breaks a same-timestamp tie toward the later episode for the next suggestion", () => {
		const result = computeSmartPlay({
			metadata: parityMeta,
			mediaFiles: parityFiles,
			progressRows: [completedParity(1, "2026-01-02T00:00:00Z"), completedParity(2, "2026-01-02T00:00:00Z")],
			seasons: paritySeasons,
			episodes: parityEpisodes,
		});

		expect(result).toEqual({
			suggestion: {
				type: "next_episode",
				mediaFileId: "file-3",
				resumePositionSeconds: null,
				seasonNumber: 1,
				episodeNumber: 3,
				episodeTitle: "Episode 3",
				seriesTitle: "Example Show",
				year: 2026,
			},
			specialsCount: 0,
		});
	});

	test("breaks a same-timestamp tie toward the later episode for resuming", () => {
		const result = computeSmartPlay({
			metadata: parityMeta,
			mediaFiles: parityFiles,
			progressRows: [
				completedParity(2, "2026-01-02T00:00:00Z"),
				{
					mediaFileId: "file-3",
					episodeId: "ep-3",
					position: 500,
					duration: 1200,
					completed: false,
					updatedAt: new Date("2026-01-02T00:00:00Z"),
				},
			],
			seasons: paritySeasons,
			episodes: parityEpisodes,
		});

		expect(result).toEqual({
			suggestion: {
				type: "continue",
				mediaFileId: "file-3",
				resumePositionSeconds: 500,
				seasonNumber: 1,
				episodeNumber: 3,
				episodeTitle: "Episode 3",
				seriesTitle: "Example Show",
				year: 2026,
			},
			specialsCount: 0,
		});
	});
});

describe("computeSmartPlay parity for empty and multi-season series", () => {
	test("returns no suggestion for a series with seasons but no episodes or files", () => {
		const result = computeSmartPlay({ metadata: parityMeta, mediaFiles: [], progressRows: [], seasons: paritySeasons, episodes: [] });

		expect(result).toEqual({ suggestion: null, specialsCount: 0 });
	});

	test("returns no suggestion for episodes without files", () => {
		const result = computeSmartPlay({
			metadata: parityMeta,
			mediaFiles: [],
			progressRows: [],
			seasons: paritySeasons,
			episodes: parityEpisodes.slice(0, 3),
		});

		expect(result).toEqual({ suggestion: null, specialsCount: 0 });
	});

	test("labels the first episode of the next season after the last episode of the previous season", () => {
		const result = computeSmartPlay({
			metadata: parityMeta,
			mediaFiles: [
				{ id: "file-s1e1", movieId: null, episodeId: "ep-s1e1", isDefault: false, updatedAt: new Date("2026-01-01T00:00:00Z") },
				{ id: "file-s1e2", movieId: null, episodeId: "ep-s1e2", isDefault: false, updatedAt: new Date("2026-01-01T00:00:00Z") },
				{ id: "file-s2e1", movieId: null, episodeId: "ep-s2e1", isDefault: false, updatedAt: new Date("2026-01-01T00:00:00Z") },
			],
			progressRows: [
				{
					mediaFileId: "file-s1e2",
					episodeId: "ep-s1e2",
					position: 1200,
					duration: 1200,
					completed: true,
					updatedAt: new Date("2026-01-02T00:00:00Z"),
				},
			],
			seasons: [
				{ id: "season-1", seasonNumber: 1 },
				{ id: "season-2", seasonNumber: 2 },
			],
			episodes: [
				{ id: "ep-s1e1", seasonId: "season-1", episodeNumber: 1, title: "A", episodeType: "regular" },
				{ id: "ep-s1e2", seasonId: "season-1", episodeNumber: 2, title: "B", episodeType: "regular" },
				{ id: "ep-s2e1", seasonId: "season-2", episodeNumber: 1, title: "C", episodeType: "regular" },
			],
		});

		expect(result).toEqual({
			suggestion: {
				type: "next_episode",
				mediaFileId: "file-s2e1",
				resumePositionSeconds: null,
				seasonNumber: 2,
				episodeNumber: 1,
				episodeTitle: "C",
				seriesTitle: "Example Show",
				year: 2026,
			},
			specialsCount: 0,
		});
	});
});

describe("computeSmartPlay parity for specials and absent display fields", () => {
	test("carries the season row number for a special stored in season 1 under the season-zero policy", () => {
		const result = computeSmartPlay(
			{
				metadata: parityMeta,
				mediaFiles: [
					{ id: "file-special", movieId: null, episodeId: "ep-special", isDefault: false, updatedAt: new Date("2026-01-01T00:00:00Z") },
					{ id: "file-1", movieId: null, episodeId: "ep-1", isDefault: false, updatedAt: new Date("2026-01-01T00:00:00Z") },
				],
				progressRows: [],
				seasons: paritySeasons,
				episodes: [
					{ id: "ep-special", seasonId: "season-1", episodeNumber: 99, title: "OVA", episodeType: "special" },
					{ id: "ep-1", seasonId: "season-1", episodeNumber: 1, title: "Pilot", episodeType: "regular" },
				],
			},
			{ specialsPolicy: "seasonZero" },
		);

		expect(result).toEqual({
			suggestion: {
				type: "new",
				mediaFileId: "file-special",
				resumePositionSeconds: null,
				seasonNumber: 1,
				episodeNumber: 99,
				episodeTitle: "OVA",
				seriesTitle: "Example Show",
				year: 2026,
			},
			specialsCount: 1,
		});
	});

	test("breaks a file tie by id when files carry no timestamp or default flag", () => {
		const result = computeSmartPlay({
			metadata: parityMeta,
			mediaFiles: [
				{ id: "file-b", movieId: null, episodeId: "ep-1" },
				{ id: "file-a", movieId: null, episodeId: "ep-1" },
				{ id: "file-2", movieId: null, episodeId: "ep-2" },
			],
			progressRows: [],
			seasons: paritySeasons,
			episodes: parityEpisodes.slice(0, 2),
		});

		expect(result).toEqual({
			suggestion: {
				type: "new",
				mediaFileId: "file-a",
				resumePositionSeconds: null,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeTitle: "Episode 1",
				seriesTitle: "Example Show",
				year: 2026,
			},
			specialsCount: 0,
		});
	});

	test("leaves display fields absent when the series and episode carry no title or year", () => {
		const result = computeSmartPlay({
			metadata: { type: "tv_show" },
			mediaFiles: parityFiles.slice(0, 2),
			progressRows: [completedParity(1, "2026-01-02T00:00:00Z")],
			seasons: paritySeasons,
			episodes: [
				{ id: "ep-1", seasonId: "season-1", episodeNumber: 1, title: null, episodeType: "regular" },
				{ id: "ep-2", seasonId: "season-1", episodeNumber: 2, title: null, episodeType: "regular" },
			],
		});

		expect(result).toEqual({
			suggestion: { type: "next_episode", mediaFileId: "file-2", resumePositionSeconds: null, seasonNumber: 1, episodeNumber: 2 },
			specialsCount: 0,
		});
		expect(result.suggestion?.episodeTitle).toBeUndefined();
		expect(result.suggestion?.seriesTitle).toBeUndefined();
		expect(result.suggestion?.year).toBeUndefined();
	});
});

const overviewMeta = { type: "tv_show", numberingMode: null, title: "Example Show", releaseDate: "2026-03-04" };
const season1 = [{ id: "season-1", seasonNumber: 1 }];
const t0 = new Date("2026-01-01T00:00:00Z");

function overviewFile(id: string, episodeId: string, extra: { isDefault?: boolean; updatedAt?: Date } = {}) {
	return { id, movieId: null, episodeId, isDefault: extra.isDefault ?? false, updatedAt: extra.updatedAt ?? t0 };
}
function overviewEpisode(
	id: string,
	seasonId: string,
	episodeNumber: number,
	extra: { title?: string | null; episodeType?: string; absoluteNumber?: number | null } = {},
) {
	return {
		id,
		seasonId,
		episodeNumber,
		absoluteNumber: extra.absoluteNumber ?? null,
		title: extra.title === undefined ? `Episode ${episodeNumber}` : extra.title,
		episodeType: extra.episodeType ?? "regular",
	};
}
function overviewProgress(mediaFileId: string, episodeId: string, completedAt: string) {
	return { mediaFileId, episodeId, position: 1200, duration: 1200, completed: true, updatedAt: new Date(completedAt) };
}
function standardEpisodes(count: number) {
	return Array.from({ length: count }, (_, index) => overviewEpisode(`ep-${index + 1}`, "season-1", index + 1));
}
function standardFiles(count: number) {
	return Array.from({ length: count }, (_, index) => overviewFile(`file-${index + 1}`, `ep-${index + 1}`));
}

describe("computePlaybackOverview in-progress and completed series", () => {
	test("resumes the in-progress episode and names the episode after the one being played", () => {
		const result = computePlaybackOverview(
			{
				metadata: overviewMeta,
				mediaFiles: standardFiles(4),
				progressRows: [
					overviewProgress("file-1", "ep-1", "2026-01-02T00:00:00Z"),
					{
						mediaFileId: "file-2",
						episodeId: "ep-2",
						position: 500,
						duration: 1200,
						completed: false,
						updatedAt: new Date("2026-01-03T00:00:00Z"),
					},
				],
				seasons: season1,
				episodes: standardEpisodes(4),
			},
			{ metadataId: "meta-1", currentEpisode: { id: "ep-2", seasonId: "season-1" } },
		);

		expect(result.nextEpisode).toEqual({
			type: "next_episode",
			mediaFileId: "file-3",
			seasonNumber: 1,
			episodeNumber: 3,
			episodeTitle: "Episode 3",
			seriesTitle: "Example Show",
			year: 2026,
		});
		expect(result.smartPlay).toEqual({
			suggestion: {
				type: "continue",
				mediaFileId: "file-2",
				resumePositionSeconds: 500,
				seasonNumber: 1,
				episodeNumber: 2,
				episodeTitle: "Episode 2",
				seriesTitle: "Example Show",
				year: 2026,
			},
			specialsCount: 0,
		});
		expect(result.progress.status).toBe("in_progress");
		expect(result.progress.completedEpisodes).toBe(1);
		expect(result.progress.totalEpisodes).toBe(4);
	});

	test("names no follow-up after the completed last episode and restarts at the first episode", () => {
		const result = computePlaybackOverview(
			{
				metadata: overviewMeta,
				mediaFiles: standardFiles(2),
				progressRows: [
					overviewProgress("file-1", "ep-1", "2026-01-02T00:00:00Z"),
					overviewProgress("file-2", "ep-2", "2026-01-03T00:00:00Z"),
				],
				seasons: season1,
				episodes: standardEpisodes(2),
			},
			{ metadataId: "meta-1", currentEpisode: { id: "ep-2", seasonId: "season-1" } },
		);

		expect(result.nextEpisode).toBeNull();
		expect(result.smartPlay).toEqual({
			suggestion: {
				type: "new",
				mediaFileId: "file-1",
				resumePositionSeconds: null,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeTitle: "Episode 1",
				seriesTitle: "Example Show",
				year: 2026,
			},
			specialsCount: 0,
		});
		expect(result.progress.status).toBe("watched");
		expect(result.progress.completedEpisodes).toBe(2);
		expect(result.progress.totalEpisodes).toBe(2);
	});
});

describe("computePlaybackOverview mid-season and season-zero specials", () => {
	test("names the mid-season follow-up while the suggestion points at the first unwatched episode", () => {
		const result = computePlaybackOverview(
			{
				metadata: overviewMeta,
				mediaFiles: standardFiles(4),
				progressRows: [overviewProgress("file-1", "ep-1", "2026-01-02T00:00:00Z")],
				seasons: season1,
				episodes: standardEpisodes(4),
			},
			{ metadataId: "meta-1", currentEpisode: { id: "ep-2", seasonId: "season-1" } },
		);

		expect(result.nextEpisode).toEqual({
			type: "next_episode",
			mediaFileId: "file-3",
			seasonNumber: 1,
			episodeNumber: 3,
			episodeTitle: "Episode 3",
			seriesTitle: "Example Show",
			year: 2026,
		});
		expect(result.smartPlay).toEqual({
			suggestion: {
				type: "next_episode",
				mediaFileId: "file-2",
				resumePositionSeconds: null,
				seasonNumber: 1,
				episodeNumber: 2,
				episodeTitle: "Episode 2",
				seriesTitle: "Example Show",
				year: 2026,
			},
			specialsCount: 0,
		});
		expect(result.progress.status).toBe("in_progress");
	});

	test("names the first regular episode after a season-zero special", () => {
		const result = computePlaybackOverview(
			{
				metadata: overviewMeta,
				mediaFiles: [overviewFile("file-special", "ep-special"), overviewFile("file-1", "ep-1"), overviewFile("file-2", "ep-2")],
				progressRows: [],
				seasons: [
					{ id: "season-0", seasonNumber: 0 },
					{ id: "season-1", seasonNumber: 1 },
				],
				episodes: [
					overviewEpisode("ep-special", "season-0", 1, { title: "OVA", episodeType: "special" }),
					overviewEpisode("ep-1", "season-1", 1),
					overviewEpisode("ep-2", "season-1", 2),
				],
			},
			{ metadataId: "meta-1", specialsPolicy: "seasonZero", currentEpisode: { id: "ep-special", seasonId: "season-0" } },
		);

		expect(result.nextEpisode).toEqual({
			type: "next_episode",
			mediaFileId: "file-1",
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			seriesTitle: "Example Show",
			year: 2026,
		});
		expect(result.smartPlay).toEqual({
			suggestion: {
				type: "new",
				mediaFileId: "file-special",
				resumePositionSeconds: null,
				seasonNumber: 0,
				episodeNumber: 1,
				episodeTitle: "OVA",
				seriesTitle: "Example Show",
				year: 2026,
			},
			specialsCount: 1,
		});
	});
});

describe("computePlaybackOverview specials stored in season 1", () => {
	test("names no follow-up after a special stored in season 1 under the season-zero policy", () => {
		const data = {
			metadata: overviewMeta,
			mediaFiles: [overviewFile("file-special", "ep-special"), overviewFile("file-1", "ep-1")],
			progressRows: [],
			seasons: season1,
			episodes: [
				overviewEpisode("ep-special", "season-1", 99, { title: "OVA", episodeType: "special" }),
				overviewEpisode("ep-1", "season-1", 1),
			],
		};
		const result = computePlaybackOverview(data, {
			metadataId: "meta-1",
			specialsPolicy: "seasonZero",
			currentEpisode: { id: "ep-special", seasonId: "season-1" },
		});

		expect(result.nextEpisode).toBeNull();
		expect(result.smartPlay).toEqual({
			suggestion: {
				type: "new",
				mediaFileId: "file-special",
				resumePositionSeconds: null,
				seasonNumber: 1,
				episodeNumber: 99,
				episodeTitle: "OVA",
				seriesTitle: "Example Show",
				year: 2026,
			},
			specialsCount: 1,
		});
	});

	test("names a special stored in season 1 as the follow-up of its preceding regular episode", () => {
		const data = {
			metadata: overviewMeta,
			mediaFiles: [overviewFile("file-special", "ep-special"), overviewFile("file-1", "ep-1")],
			progressRows: [],
			seasons: season1,
			episodes: [
				overviewEpisode("ep-special", "season-1", 99, { title: "OVA", episodeType: "special" }),
				overviewEpisode("ep-1", "season-1", 1),
			],
		};
		const result = computePlaybackOverview(data, {
			metadataId: "meta-1",
			specialsPolicy: "seasonZero",
			currentEpisode: { id: "ep-1", seasonId: "season-1" },
		});

		expect(result.nextEpisode).toEqual({
			type: "next_episode",
			mediaFileId: "file-special",
			seasonNumber: 1,
			episodeNumber: 99,
			episodeTitle: "OVA",
			seriesTitle: "Example Show",
			year: 2026,
		});
		expect(result.smartPlay).toEqual({
			suggestion: {
				type: "new",
				mediaFileId: "file-special",
				resumePositionSeconds: null,
				seasonNumber: 1,
				episodeNumber: 99,
				episodeTitle: "OVA",
				seriesTitle: "Example Show",
				year: 2026,
			},
			specialsCount: 1,
		});
	});
});

describe("computePlaybackOverview multi-file and untouched series", () => {
	test("prefers the default file of a multi-file follow-up episode", () => {
		const result = computePlaybackOverview(
			{
				metadata: overviewMeta,
				mediaFiles: [
					overviewFile("file-1", "ep-1"),
					overviewFile("file-2-newer", "ep-2", { updatedAt: new Date("2026-02-01T00:00:00Z") }),
					overviewFile("file-2-default", "ep-2", { isDefault: true }),
				],
				progressRows: [overviewProgress("file-1", "ep-1", "2026-01-02T00:00:00Z")],
				seasons: season1,
				episodes: standardEpisodes(2),
			},
			{ metadataId: "meta-1", currentEpisode: { id: "ep-1", seasonId: "season-1" } },
		);

		expect(result.nextEpisode).toEqual({
			type: "next_episode",
			mediaFileId: "file-2-default",
			seasonNumber: 1,
			episodeNumber: 2,
			episodeTitle: "Episode 2",
			seriesTitle: "Example Show",
			year: 2026,
		});
		expect(result.smartPlay).toEqual({
			suggestion: {
				type: "next_episode",
				mediaFileId: "file-2-default",
				resumePositionSeconds: null,
				seasonNumber: 1,
				episodeNumber: 2,
				episodeTitle: "Episode 2",
				seriesTitle: "Example Show",
				year: 2026,
			},
			specialsCount: 0,
		});
	});

	test("names the second episode of an untouched series while the suggestion starts at the first", () => {
		const result = computePlaybackOverview(
			{
				metadata: overviewMeta,
				mediaFiles: standardFiles(3),
				progressRows: [],
				seasons: season1,
				episodes: standardEpisodes(3),
			},
			{ metadataId: "meta-1", currentEpisode: { id: "ep-1", seasonId: "season-1" } },
		);

		expect(result.nextEpisode).toEqual({
			type: "next_episode",
			mediaFileId: "file-2",
			seasonNumber: 1,
			episodeNumber: 2,
			episodeTitle: "Episode 2",
			seriesTitle: "Example Show",
			year: 2026,
		});
		expect(result.smartPlay).toEqual({
			suggestion: {
				type: "new",
				mediaFileId: "file-1",
				resumePositionSeconds: null,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeTitle: "Episode 1",
				seriesTitle: "Example Show",
				year: 2026,
			},
			specialsCount: 0,
		});
		expect(result.progress.status).toBe("unwatched");
		expect(result.progress.completedEpisodes).toBe(0);
		expect(result.progress.totalEpisodes).toBe(3);
	});
});

describe("computePlaybackOverview empty series", () => {
	test("returns an unwatched empty overview for a series with seasons but no episodes or files", () => {
		const result = computePlaybackOverview(
			{ metadata: overviewMeta, mediaFiles: [], progressRows: [], seasons: season1, episodes: [] },
			{ metadataId: "meta-1", currentEpisode: { id: "ep-1", seasonId: "season-1" } },
		);

		expect(result).toEqual({
			progress: {
				status: "unwatched",
				progress: null,
				resumePositionSeconds: null,
				completedEpisodes: 0,
				totalEpisodes: 0,
				episodes: {},
				fileProgress: {},
			},
			smartPlay: { suggestion: null, specialsCount: 0 },
			nextEpisode: null,
		});
	});

	test("returns an unwatched empty overview for a series without seasons", () => {
		const result = computePlaybackOverview(
			{ metadata: overviewMeta, mediaFiles: [], progressRows: [], seasons: [], episodes: [] },
			{ metadataId: "meta-1", currentEpisode: { id: "ep-1", seasonId: "season-1" } },
		);

		expect(result).toEqual({
			progress: {
				status: "unwatched",
				progress: null,
				resumePositionSeconds: null,
				completedEpisodes: 0,
				totalEpisodes: 0,
				episodes: {},
				fileProgress: {},
			},
			smartPlay: { suggestion: null, specialsCount: 0 },
			nextEpisode: null,
		});
	});
});

describe("computePlaybackOverview across season boundaries", () => {
	test("names the first episode of the next season after the last episode of a season", () => {
		const result = computePlaybackOverview(
			{
				metadata: overviewMeta,
				mediaFiles: [overviewFile("file-s1e1", "ep-s1e1"), overviewFile("file-s1e2", "ep-s1e2"), overviewFile("file-s2e1", "ep-s2e1")],
				progressRows: [
					overviewProgress("file-s1e1", "ep-s1e1", "2026-01-02T00:00:00Z"),
					overviewProgress("file-s1e2", "ep-s1e2", "2026-01-03T00:00:00Z"),
				],
				seasons: [
					{ id: "season-1", seasonNumber: 1 },
					{ id: "season-2", seasonNumber: 2 },
				],
				episodes: [
					overviewEpisode("ep-s1e1", "season-1", 1),
					overviewEpisode("ep-s1e2", "season-1", 2),
					overviewEpisode("ep-s2e1", "season-2", 1),
				],
			},
			{ metadataId: "meta-1", currentEpisode: { id: "ep-s1e2", seasonId: "season-1" } },
		);

		expect(result.nextEpisode).toEqual({
			type: "next_episode",
			mediaFileId: "file-s2e1",
			seasonNumber: 2,
			episodeNumber: 1,
			episodeTitle: "Episode 1",
			seriesTitle: "Example Show",
			year: 2026,
		});
		expect(result.smartPlay).toEqual({
			suggestion: {
				type: "next_episode",
				mediaFileId: "file-s2e1",
				resumePositionSeconds: null,
				seasonNumber: 2,
				episodeNumber: 1,
				episodeTitle: "Episode 1",
				seriesTitle: "Example Show",
				year: 2026,
			},
			specialsCount: 0,
		});
	});

	test("names no follow-up when the first episode of the next season has no file", () => {
		const result = computePlaybackOverview(
			{
				metadata: overviewMeta,
				mediaFiles: [overviewFile("file-s1e1", "ep-s1e1"), overviewFile("file-s2e2", "ep-s2e2")],
				progressRows: [overviewProgress("file-s1e1", "ep-s1e1", "2026-01-02T00:00:00Z")],
				seasons: [
					{ id: "season-1", seasonNumber: 1 },
					{ id: "season-2", seasonNumber: 2 },
				],
				episodes: [
					overviewEpisode("ep-s1e1", "season-1", 1),
					overviewEpisode("ep-s2e1", "season-2", 1),
					overviewEpisode("ep-s2e2", "season-2", 2),
				],
			},
			{ metadataId: "meta-1", currentEpisode: { id: "ep-s1e1", seasonId: "season-1" } },
		);

		expect(result.nextEpisode).toBeNull();
		expect(result.smartPlay).toEqual({
			suggestion: {
				type: "next_episode",
				mediaFileId: "file-s2e2",
				resumePositionSeconds: null,
				seasonNumber: 2,
				episodeNumber: 2,
				episodeTitle: "Episode 2",
				seriesTitle: "Example Show",
				year: 2026,
			},
			specialsCount: 0,
		});
	});
});

describe("computePlaybackOverview missing follow-ups", () => {
	test("names no follow-up when the next episode in the same season has no file", () => {
		const result = computePlaybackOverview(
			{
				metadata: overviewMeta,
				mediaFiles: [overviewFile("file-1", "ep-1"), overviewFile("file-3", "ep-3")],
				progressRows: [],
				seasons: season1,
				episodes: standardEpisodes(3),
			},
			{ metadataId: "meta-1", currentEpisode: { id: "ep-1", seasonId: "season-1" } },
		);

		expect(result.nextEpisode).toBeNull();
		expect(result.smartPlay).toEqual({
			suggestion: {
				type: "new",
				mediaFileId: "file-1",
				resumePositionSeconds: null,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeTitle: "Episode 1",
				seriesTitle: "Example Show",
				year: 2026,
			},
			specialsCount: 0,
		});
	});

	test("names no follow-up for an episode outside the series data", () => {
		const result = computePlaybackOverview(
			{
				metadata: overviewMeta,
				mediaFiles: standardFiles(1),
				progressRows: [],
				seasons: season1,
				episodes: standardEpisodes(1),
			},
			{ metadataId: "meta-1", currentEpisode: { id: "ep-missing", seasonId: "season-1" } },
		);

		expect(result.nextEpisode).toBeNull();
		expect(result.smartPlay).toEqual({
			suggestion: {
				type: "new",
				mediaFileId: "file-1",
				resumePositionSeconds: null,
				seasonNumber: 1,
				episodeNumber: 1,
				episodeTitle: "Episode 1",
				seriesTitle: "Example Show",
				year: 2026,
			},
			specialsCount: 0,
		});
	});
});

describe("computePlaybackOverview shared saved rows", () => {
	test("the smart-play suggestion still reads saved timestamps as Dates after the progress aggregate", () => {
		const result = computePlaybackOverview(
			{
				metadata: overviewMeta,
				mediaFiles: standardFiles(3),
				progressRows: [overviewProgress("file-1", "ep-1", "2026-01-02T00:00:00Z")],
				seasons: season1,
				episodes: standardEpisodes(3),
			},
			{
				metadataId: "meta-1",
				nextUpRules: { rejectedSeriesIds: [], maxAgeDays: 7, rewatchSeriesIds: [] },
				now: new Date("2026-01-05T00:00:00Z"),
			},
		);

		expect(result.smartPlay.suggestion).toMatchObject({ type: "next_episode", mediaFileId: "file-2" });
		expect(result.progress.fileProgress["file-1"]?.progress?.updatedAt).toBe("2026-01-02T00:00:00.000Z");
	});
});

describe("computePlaybackOverview manual order and rejected series", () => {
	test("follows a manual episode order for the follow-up and the suggestion", () => {
		const result = computePlaybackOverview(
			{
				metadata: overviewMeta,
				mediaFiles: [overviewFile("f-a", "ep-a"), overviewFile("f-b", "ep-b"), overviewFile("f-c", "ep-c")],
				progressRows: [],
				seasons: season1,
				episodes: [
					overviewEpisode("ep-a", "season-1", 1, { title: "A", absoluteNumber: 2 }),
					overviewEpisode("ep-b", "season-1", 2, { title: "B", absoluteNumber: 3 }),
					overviewEpisode("ep-c", "season-1", 3, { title: "C", absoluteNumber: 1 }),
				],
			},
			{
				metadataId: "meta-1",
				episodeOrder: { mode: "manual", episodeIds: ["ep-b", "ep-a", "ep-c"] },
				currentEpisode: { id: "ep-b", seasonId: "season-1" },
			},
		);

		expect(result.nextEpisode).toEqual({
			type: "next_episode",
			mediaFileId: "f-a",
			seasonNumber: 1,
			episodeNumber: 1,
			episodeTitle: "A",
			seriesTitle: "Example Show",
			year: 2026,
		});
		expect(result.smartPlay).toEqual({
			suggestion: {
				type: "new",
				mediaFileId: "f-b",
				resumePositionSeconds: null,
				seasonNumber: 1,
				episodeNumber: 2,
				episodeTitle: "B",
				seriesTitle: "Example Show",
				year: 2026,
			},
			specialsCount: 0,
		});
	});

	test("suppresses the follow-up and the suggestion for a series rejected by Next Up rules", () => {
		const result = computePlaybackOverview(
			{
				metadata: overviewMeta,
				mediaFiles: standardFiles(3),
				progressRows: [],
				seasons: season1,
				episodes: standardEpisodes(3),
			},
			{
				metadataId: "meta-1",
				nextUpRules: { rejectedSeriesIds: ["meta-1"], maxAgeDays: null, rewatchSeriesIds: [] },
				currentEpisode: { id: "ep-1", seasonId: "season-1" },
			},
		);

		expect(result.nextEpisode).toBeNull();
		expect(result.smartPlay).toEqual({ suggestion: null, specialsCount: 0 });
		expect(result.progress.status).toBe("unwatched");
		expect(result.progress.totalEpisodes).toBe(3);
	});
});
