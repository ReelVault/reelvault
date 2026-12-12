import { describe, expect, test } from "bun:test";
import type { ContinueWatchingData } from "@/modules/streaming/streaming.types";
import { buildContinueWatching } from "./continue-watching.builder";

function createData(overrides: Partial<ContinueWatchingData> = {}): ContinueWatchingData {
	return {
		progressRows: [],
		metadataList: [],
		mediaFiles: [],
		seasons: [],
		episodes: [],
		backdrops: [],
		...overrides,
	};
}

describe("continue watching specials policy", () => {
	const data: ContinueWatchingData = {
		progressRows: [
			{
				mediaFileId: "file-special",
				metadataId: "meta-series",
				movieId: null,
				episodeId: "ep-special",
				position: 300,
				duration: 1200,
				completed: false,
				audioStreamIndex: null,
				subtitleId: null,
				updatedAt: new Date("2026-01-02T00:00:00Z"),
			},
		],
		metadataList: [
			{
				id: "meta-series",
				title: "Series",
				type: "tv_show",
				numberingMode: null,
				addedAt: new Date("2026-01-01T00:00:00Z"),
			},
		],
		mediaFiles: [
			{
				id: "file-special",
				metadataId: "meta-series",
				movieId: null,
				episodeId: "ep-special",
				duration: 1200,
				isDefault: true,
				updatedAt: new Date("2026-01-01T00:00:00Z"),
			},
		],
		seasons: [
			{ id: "season-0", metadataId: "meta-series", seasonNumber: 0 },
			{ id: "season-1", metadataId: "meta-series", seasonNumber: 1 },
		],
		episodes: [
			{
				id: "ep-special",
				seasonId: "season-0",
				episodeNumber: 1,
				absoluteNumber: null,
				title: "Holiday special",
				episodeType: "special",
			},
		],
		backdrops: [],
	};

	test("leaves a special out of continue watching under the default policy", () => {
		expect(buildContinueWatching(data, 12)).toEqual([]);
	});

	test("resumes a special in season 0 under the seasonZero policy", () => {
		const items = buildContinueWatching(data, 12, 0, { specialsPolicies: { "meta-series": "seasonZero" } });

		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			mediaFileId: "file-special",
			episode: { seasonNumber: 0, episodeNumber: 1, title: "Holiday special" },
		});
	});

	test("leaves a special out of continue watching under the hidden policy", () => {
		expect(buildContinueWatching(data, 12, 0, { specialsPolicies: { "meta-series": "hidden" } })).toEqual([]);
	});
});

describe("continue watching builder", () => {
	test("returns no items without progress rows", () => {
		expect(buildContinueWatching(createData(), 12)).toEqual([]);
	});

	test("builds a movie candidate from in-progress playback", () => {
		const items = buildContinueWatching(
			createData({
				progressRows: [
					{
						mediaFileId: "file-1",
						metadataId: "meta-1",
						movieId: "movie-1",
						episodeId: null,
						position: 600,
						duration: 1200,
						completed: false,
						audioStreamIndex: null,
						subtitleId: null,
						updatedAt: new Date("2026-01-02T00:00:00Z"),
					},
				],
				metadataList: [{ id: "meta-1", title: "Movie", type: "movie", numberingMode: null, addedAt: new Date("2026-01-01T00:00:00Z") }],
				mediaFiles: [
					{
						id: "file-1",
						metadataId: "meta-1",
						movieId: "movie-1",
						episodeId: null,
						duration: 1200,
						isDefault: true,
						updatedAt: new Date("2026-01-01T00:00:00Z"),
					},
				],
				backdrops: [{ metadataId: "meta-1", imageId: "image-1", imageUpdatedAt: new Date("2026-01-05T00:00:00Z") }],
			}),
			12,
		);

		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			mediaFileId: "file-1",
			metadata: { id: "meta-1", title: "Movie", type: "movie" },
			backdropId: "image-1",
			backdropUpdatedAt: new Date("2026-01-05T00:00:00Z"),
			episode: null,
			position: 600,
			progressPercent: 50,
		});
		expect(items[0]).not.toHaveProperty("updatedAt");
	});

	test("skips completed movies", () => {
		const items = buildContinueWatching(
			createData({
				progressRows: [
					{
						mediaFileId: "file-1",
						metadataId: "meta-1",
						movieId: "movie-1",
						episodeId: null,
						position: 1200,
						duration: 1200,
						completed: true,
						audioStreamIndex: null,
						subtitleId: null,
						updatedAt: new Date("2026-01-02T00:00:00Z"),
					},
				],
				metadataList: [{ id: "meta-1", title: "Movie", type: "movie", numberingMode: null, addedAt: new Date("2026-01-01T00:00:00Z") }],
			}),
			12,
		);

		expect(items).toEqual([]);
	});
});

describe("continue watching builder: most recent active episode", () => {
	test("continues the most recently active episode of a show", () => {
		const items = buildContinueWatching(
			createData({
				progressRows: [
					{
						mediaFileId: "file-2",
						metadataId: "meta-1",
						movieId: null,
						episodeId: "ep-2",
						position: 300,
						duration: 1200,
						completed: false,
						audioStreamIndex: 1,
						subtitleId: null,
						updatedAt: new Date("2026-01-03T00:00:00Z"),
					},
					{
						mediaFileId: "file-1",
						metadataId: "meta-1",
						movieId: null,
						episodeId: "ep-1",
						position: 1200,
						duration: 1200,
						completed: true,
						audioStreamIndex: null,
						subtitleId: null,
						updatedAt: new Date("2026-01-02T00:00:00Z"),
					},
				],
				metadataList: [{ id: "meta-1", title: "Show", type: "tv_show", numberingMode: null, addedAt: new Date("2026-01-01T00:00:00Z") }],
				mediaFiles: [
					{
						id: "file-1",
						metadataId: "meta-1",
						movieId: null,
						episodeId: "ep-1",
						duration: 1200,
						isDefault: true,
						updatedAt: new Date("2026-01-01T00:00:00Z"),
					},
					{
						id: "file-2",
						metadataId: "meta-1",
						movieId: null,
						episodeId: "ep-2",
						duration: 1200,
						isDefault: true,
						updatedAt: new Date("2026-01-01T00:00:00Z"),
					},
				],
				seasons: [{ id: "season-1", metadataId: "meta-1", seasonNumber: 1 }],
				episodes: [
					{ id: "ep-1", seasonId: "season-1", episodeNumber: 1, absoluteNumber: null, title: "Pilot", episodeType: "regular" },
					{ id: "ep-2", seasonId: "season-1", episodeNumber: 2, absoluteNumber: null, title: "Second", episodeType: "regular" },
				],
			}),
			12,
		);

		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			mediaFileId: "file-2",
			metadata: { type: "tv_show" },
			episode: { title: "Second", episodeNumber: 2, seasonNumber: 1 },
			position: 300,
			audioStreamIndex: 1,
		});
	});
});

describe("continue watching builder: absolute numbering", () => {
	test("follows absolute numbering when the show uses it, not season order", () => {
		// Absolute order is ep-2 (1), then ep-1 (3); season order would end after ep-2.
		const items = buildContinueWatching(
			createData({
				progressRows: [
					{
						mediaFileId: "file-2",
						metadataId: "meta-1",
						movieId: null,
						episodeId: "ep-2",
						position: 1200,
						duration: 1200,
						completed: true,
						audioStreamIndex: null,
						subtitleId: null,
						updatedAt: new Date("2026-01-02T00:00:00Z"),
					},
				],
				metadataList: [
					{ id: "meta-1", title: "Anime", type: "tv_show", numberingMode: "absolute", addedAt: new Date("2026-01-01T00:00:00Z") },
				],
				mediaFiles: [
					{
						id: "file-1",
						metadataId: "meta-1",
						movieId: null,
						episodeId: "ep-1",
						duration: 1200,
						isDefault: true,
						updatedAt: new Date("2026-01-01T00:00:00Z"),
					},
					{
						id: "file-2",
						metadataId: "meta-1",
						movieId: null,
						episodeId: "ep-2",
						duration: 1200,
						isDefault: true,
						updatedAt: new Date("2026-01-01T00:00:00Z"),
					},
				],
				seasons: [{ id: "season-1", metadataId: "meta-1", seasonNumber: 1 }],
				episodes: [
					{ id: "ep-1", seasonId: "season-1", episodeNumber: 1, absoluteNumber: 3, title: "Pilot", episodeType: "regular" },
					{ id: "ep-2", seasonId: "season-1", episodeNumber: 2, absoluteNumber: 1, title: "Second", episodeType: "regular" },
				],
			}),
			12,
		);

		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			mediaFileId: "file-1",
			episode: { title: "Pilot", episodeNumber: 1, seasonNumber: 1 },
		});
	});
});

describe("continue watching builder: manual episode order", () => {
	const data = createData({
		progressRows: [
			{
				mediaFileId: "file-1",
				metadataId: "meta-1",
				movieId: null,
				episodeId: "ep-1",
				position: 1200,
				duration: 1200,
				completed: true,
				audioStreamIndex: null,
				subtitleId: null,
				updatedAt: new Date("2026-01-02T00:00:00Z"),
			},
		],
		metadataList: [{ id: "meta-1", title: "Show", type: "tv_show", numberingMode: null, addedAt: new Date("2026-01-01T00:00:00Z") }],
		mediaFiles: ["ep-1", "ep-2", "ep-3"].map((episodeId) => ({
			id: `file-${episodeId.slice(-1)}`,
			metadataId: "meta-1",
			movieId: null,
			episodeId,
			duration: 1200,
			isDefault: true,
			updatedAt: new Date("2026-01-01T00:00:00Z"),
		})),
		seasons: [{ id: "season-1", metadataId: "meta-1", seasonNumber: 1 }],
		episodes: ["ep-1", "ep-2", "ep-3"].map((id) => ({
			id,
			seasonId: "season-1",
			episodeNumber: Number(id.at(-1)),
			absoluteNumber: null,
			title: `Episode ${id.at(-1)}`,
			episodeType: "regular",
		})),
	});

	test("uses airing order without a stored order", () => {
		const items = buildContinueWatching(data, 12);

		expect(items[0]).toMatchObject({ mediaFileId: "file-2", episode: { title: "Episode 2" } });
	});

	test("recommends the episode the profile placed after the completed one", () => {
		const items = buildContinueWatching(data, 12, 0, {
			episodeOrders: { "meta-1": { mode: "manual", episodeIds: ["ep-1", "ep-3", "ep-2"] } },
		});

		expect(items[0]).toMatchObject({ mediaFileId: "file-3", episode: { title: "Episode 3" } });
	});
});

describe("continue watching builder: next episode after completion", () => {
	test("recommends the next episode when the active one is completed", () => {
		const items = buildContinueWatching(
			createData({
				progressRows: [
					{
						mediaFileId: "file-1",
						metadataId: "meta-1",
						movieId: null,
						episodeId: "ep-1",
						position: 1200,
						duration: 1200,
						completed: true,
						audioStreamIndex: null,
						subtitleId: null,
						updatedAt: new Date("2026-01-02T00:00:00Z"),
					},
				],
				metadataList: [{ id: "meta-1", title: "Show", type: "tv_show", numberingMode: null, addedAt: new Date("2026-01-01T00:00:00Z") }],
				mediaFiles: [
					{
						id: "file-1",
						metadataId: "meta-1",
						movieId: null,
						episodeId: "ep-1",
						duration: 1200,
						isDefault: true,
						updatedAt: new Date("2026-01-01T00:00:00Z"),
					},
					{
						id: "file-2",
						metadataId: "meta-1",
						movieId: null,
						episodeId: "ep-2",
						duration: 1800,
						isDefault: true,
						updatedAt: new Date("2026-01-01T00:00:00Z"),
					},
				],
				seasons: [{ id: "season-1", metadataId: "meta-1", seasonNumber: 1 }],
				episodes: [
					{ id: "ep-1", seasonId: "season-1", episodeNumber: 1, absoluteNumber: null, title: "Pilot", episodeType: "regular" },
					{ id: "ep-2", seasonId: "season-1", episodeNumber: 2, absoluteNumber: null, title: "Second", episodeType: "regular" },
				],
			}),
			12,
		);

		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			mediaFileId: "file-2",
			episode: { title: "Second", episodeNumber: 2 },
			position: 0,
			duration: 1800,
			progressPercent: 0,
		});
	});

	test("sorts candidates by activity and clamps the limit", () => {
		const progressRows = ["meta-1", "meta-2", "meta-3"].map((metadataId, index) => ({
			mediaFileId: `file-${metadataId}`,
			metadataId,
			movieId: `movie-${metadataId}`,
			episodeId: null,
			position: 100,
			duration: 1200,
			completed: false,
			audioStreamIndex: null,
			subtitleId: null,
			updatedAt: new Date(Date.UTC(2026, 0, index + 1)),
		}));
		const metadataList = progressRows.map((row) => ({
			id: row.metadataId,
			title: row.metadataId,
			type: "movie" as const,
			numberingMode: null,
			addedAt: new Date("2026-01-01T00:00:00Z"),
		}));
		const mediaFiles = progressRows.map((row) => ({
			id: row.mediaFileId,
			metadataId: row.metadataId,
			movieId: `movie-${row.metadataId}`,
			episodeId: null,
			duration: 1200,
			isDefault: true,
			updatedAt: new Date("2026-01-01T00:00:00Z"),
		}));
		const data = createData({ progressRows, metadataList, mediaFiles });

		expect(buildContinueWatching(data, 2).map((item) => item.metadata.id)).toEqual(["meta-3", "meta-2"]);
		// A limit below one is raised to one.
		expect(buildContinueWatching(data, 0).map((item) => item.metadata.id)).toEqual(["meta-3"]);
	});
});

describe("continue watching builder: batch watch state", () => {
	test("offers the first unwatched episode after a batch marked a whole season watched", () => {
		const bulkUpdatedAt = new Date("2026-01-02T00:00:00Z");
		const items = buildContinueWatching(
			createData({
				progressRows: ["ep-1", "ep-2"].map((episodeId, index) => ({
					mediaFileId: `file-${index + 1}`,
					metadataId: "meta-1",
					movieId: null,
					episodeId,
					position: 1200,
					duration: 1200,
					completed: true,
					audioStreamIndex: null,
					subtitleId: null,
					updatedAt: bulkUpdatedAt,
				})),
				metadataList: [{ id: "meta-1", title: "Show", type: "tv_show", numberingMode: null, addedAt: new Date("2026-01-01T00:00:00Z") }],
				mediaFiles: ["ep-1", "ep-2", "ep-3"].map((episodeId, index) => ({
					id: `file-${index + 1}`,
					metadataId: "meta-1",
					movieId: null,
					episodeId,
					duration: 1200,
					isDefault: true,
					updatedAt: new Date("2026-01-01T00:00:00Z"),
				})),
				seasons: [
					{ id: "season-1", metadataId: "meta-1", seasonNumber: 1 },
					{ id: "season-2", metadataId: "meta-1", seasonNumber: 2 },
				],
				episodes: [
					{ id: "ep-1", seasonId: "season-1", episodeNumber: 1, absoluteNumber: null, title: "Pilot", episodeType: "regular" },
					{ id: "ep-2", seasonId: "season-1", episodeNumber: 2, absoluteNumber: null, title: "Second", episodeType: "regular" },
					{ id: "ep-3", seasonId: "season-2", episodeNumber: 1, absoluteNumber: null, title: "New season", episodeType: "regular" },
				],
			}),
			12,
		);

		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ mediaFileId: "file-3", episode: { seasonNumber: 2, episodeNumber: 1 } });
	});

	test("skips an episode finished earlier and offers the first unfinished one after the active episode", () => {
		const items = buildContinueWatching(
			createData({
				progressRows: [
					{
						mediaFileId: "file-2",
						metadataId: "meta-1",
						movieId: null,
						episodeId: "ep-2",
						position: 1200,
						duration: 1200,
						completed: true,
						audioStreamIndex: null,
						subtitleId: null,
						updatedAt: new Date("2026-01-01T00:00:00Z"),
					},
					{
						mediaFileId: "file-1",
						metadataId: "meta-1",
						movieId: null,
						episodeId: "ep-1",
						position: 1200,
						duration: 1200,
						completed: true,
						audioStreamIndex: null,
						subtitleId: null,
						updatedAt: new Date("2026-01-02T00:00:00Z"),
					},
				],
				metadataList: [{ id: "meta-1", title: "Show", type: "tv_show", numberingMode: null, addedAt: new Date("2026-01-01T00:00:00Z") }],
				mediaFiles: ["ep-1", "ep-2", "ep-3"].map((episodeId, index) => ({
					id: `file-${index + 1}`,
					metadataId: "meta-1",
					movieId: null,
					episodeId,
					duration: 1200,
					isDefault: true,
					updatedAt: new Date("2026-01-01T00:00:00Z"),
				})),
				seasons: [{ id: "season-1", metadataId: "meta-1", seasonNumber: 1 }],
				episodes: [
					{ id: "ep-1", seasonId: "season-1", episodeNumber: 1, absoluteNumber: null, title: "Pilot", episodeType: "regular" },
					{ id: "ep-2", seasonId: "season-1", episodeNumber: 2, absoluteNumber: null, title: "Second", episodeType: "regular" },
					{ id: "ep-3", seasonId: "season-1", episodeNumber: 3, absoluteNumber: null, title: "Third", episodeType: "regular" },
				],
			}),
			12,
		);

		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ mediaFileId: "file-3", episode: { episodeNumber: 3 } });
	});
});

describe("continue watching builder: completion threshold", () => {
	test("recommends the next episode when the active one reached the completion threshold", () => {
		const items = buildContinueWatching(
			createData({
				progressRows: [
					{
						mediaFileId: "file-1",
						metadataId: "meta-1",
						movieId: null,
						episodeId: "ep-1",
						position: 1080,
						duration: 1200,
						completed: false,
						audioStreamIndex: null,
						subtitleId: null,
						updatedAt: new Date("2026-01-02T00:00:00Z"),
					},
				],
				metadataList: [{ id: "meta-1", title: "Show", type: "tv_show", numberingMode: null, addedAt: new Date("2026-01-01T00:00:00Z") }],
				mediaFiles: [
					{
						id: "file-1",
						metadataId: "meta-1",
						movieId: null,
						episodeId: "ep-1",
						duration: 1200,
						isDefault: true,
						updatedAt: new Date("2026-01-01T00:00:00Z"),
					},
					{
						id: "file-2",
						metadataId: "meta-1",
						movieId: null,
						episodeId: "ep-2",
						duration: 1800,
						isDefault: true,
						updatedAt: new Date("2026-01-01T00:00:00Z"),
					},
				],
				seasons: [{ id: "season-1", metadataId: "meta-1", seasonNumber: 1 }],
				episodes: [
					{ id: "ep-1", seasonId: "season-1", episodeNumber: 1, absoluteNumber: null, title: "Pilot", episodeType: "regular" },
					{ id: "ep-2", seasonId: "season-1", episodeNumber: 2, absoluteNumber: null, title: "Second", episodeType: "regular" },
				],
			}),
			12,
		);

		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ mediaFileId: "file-2", position: 0, duration: 1800 });
	});
});

describe("continue watching builder: minimum position threshold", () => {
	test("applies the minimum position threshold to movie candidates", () => {
		const progressRows = [
			{
				mediaFileId: "file-1",
				metadataId: "meta-1",
				movieId: "movie-1",
				episodeId: null,
				position: 60,
				duration: 1200,
				completed: false,
				audioStreamIndex: null,
				subtitleId: null,
				updatedAt: new Date("2026-01-02T00:00:00Z"),
			},
		];
		const data = createData({
			progressRows,
			metadataList: [{ id: "meta-1", title: "Movie", type: "movie", numberingMode: null, addedAt: new Date("2026-01-01T00:00:00Z") }],
			mediaFiles: [
				{
					id: "file-1",
					metadataId: "meta-1",
					movieId: "movie-1",
					episodeId: null,
					duration: 1200,
					isDefault: true,
					updatedAt: new Date("2026-01-01T00:00:00Z"),
				},
			],
		});

		expect(buildContinueWatching(data, 12, 120)).toEqual([]);
		expect(buildContinueWatching(data, 12, 60)).toHaveLength(1);
	});

	test("applies the minimum position threshold to the active episode of a show", () => {
		const data = createData({
			progressRows: [
				{
					mediaFileId: "file-2",
					metadataId: "meta-1",
					movieId: null,
					episodeId: "ep-2",
					position: 300,
					duration: 1200,
					completed: false,
					audioStreamIndex: null,
					subtitleId: null,
					updatedAt: new Date("2026-01-03T00:00:00Z"),
				},
			],
			metadataList: [{ id: "meta-1", title: "Show", type: "tv_show", numberingMode: null, addedAt: new Date("2026-01-01T00:00:00Z") }],
			mediaFiles: [
				{
					id: "file-2",
					metadataId: "meta-1",
					movieId: null,
					episodeId: "ep-2",
					duration: 1200,
					isDefault: true,
					updatedAt: new Date("2026-01-01T00:00:00Z"),
				},
			],
			seasons: [{ id: "season-1", metadataId: "meta-1", seasonNumber: 1 }],
			episodes: [{ id: "ep-2", seasonId: "season-1", episodeNumber: 2, absoluteNumber: null, title: "Second", episodeType: "regular" }],
		});

		expect(buildContinueWatching(data, 12, 400)).toEqual([]);
		expect(buildContinueWatching(data, 12, 300)).toHaveLength(1);
	});
});

describe("continue watching dismissal", () => {
	const movieData = (progress: Array<{ updatedAt: string; dismissedAt: string | null }>) =>
		createData({
			progressRows: progress.map(({ updatedAt, dismissedAt }) => ({
				mediaFileId: "file-1",
				metadataId: "meta-1",
				movieId: "movie-1",
				episodeId: null,
				position: 600,
				duration: 1200,
				completed: false,
				audioStreamIndex: null,
				subtitleId: null,
				updatedAt: new Date(updatedAt),
				dismissedAt: dismissedAt ? new Date(dismissedAt) : null,
			})),
			metadataList: [{ id: "meta-1", title: "Movie", type: "movie", numberingMode: null, addedAt: new Date("2026-01-01T00:00:00Z") }],
			mediaFiles: [
				{
					id: "file-1",
					metadataId: "meta-1",
					movieId: "movie-1",
					episodeId: null,
					duration: 1200,
					isDefault: true,
					updatedAt: new Date("2026-01-01T00:00:00Z"),
				},
			],
		});

	test("hides a title dismissed after its last progress write", () => {
		const data = movieData([{ updatedAt: "2026-01-02T00:00:00Z", dismissedAt: "2026-01-03T00:00:00Z" }]);

		expect(buildContinueWatching(data, 12)).toEqual([]);
	});

	test("hides a title whose last progress write is the dismissal itself", () => {
		const data = movieData([{ updatedAt: "2026-01-03T00:00:00Z", dismissedAt: "2026-01-03T00:00:00Z" }]);

		expect(buildContinueWatching(data, 12)).toEqual([]);
	});

	test("stays hidden against the latest of several dismissals", () => {
		const data = movieData([
			{ updatedAt: "2026-01-04T00:00:00Z", dismissedAt: "2026-01-05T00:00:00Z" },
			{ updatedAt: "2026-01-04T00:00:00Z", dismissedAt: "2026-01-03T00:00:00Z" },
		]);

		expect(buildContinueWatching(data, 12)).toEqual([]);
	});

	test("brings the title back once it is played after the dismissal", () => {
		const data = movieData([{ updatedAt: "2026-01-04T00:00:00Z", dismissedAt: "2026-01-03T00:00:00Z" }]);

		expect(buildContinueWatching(data, 12)).toHaveLength(1);
	});

	test("keeps titles that were never dismissed", () => {
		const data = movieData([{ updatedAt: "2026-01-02T00:00:00Z", dismissedAt: null }]);

		expect(buildContinueWatching(data, 12)).toHaveLength(1);
	});
});

describe("continue watching builder: low progress after a completed episode", () => {
	function episodeProgress(
		episodeId: string,
		fileId: string,
		values: { position: number; completed: boolean; updatedAt: string; dismissedAt?: string },
	): ContinueWatchingData["progressRows"][0] {
		return {
			mediaFileId: fileId,
			metadataId: "meta-1",
			movieId: null,
			episodeId,
			position: values.position,
			duration: 1200,
			completed: values.completed,
			audioStreamIndex: null,
			subtitleId: null,
			updatedAt: new Date(values.updatedAt),
			dismissedAt: values.dismissedAt ? new Date(values.dismissedAt) : null,
		};
	}

	function twoEpisodeShow(progressRows: ContinueWatchingData["progressRows"]): ContinueWatchingData {
		return createData({
			progressRows,
			metadataList: [{ id: "meta-1", title: "Show", type: "tv_show", numberingMode: null, addedAt: new Date("2026-01-01T00:00:00Z") }],
			mediaFiles: [
				{
					id: "file-1",
					metadataId: "meta-1",
					movieId: null,
					episodeId: "ep-1",
					duration: 1200,
					isDefault: true,
					updatedAt: new Date("2026-01-01T00:00:00Z"),
				},
				{
					id: "file-2",
					metadataId: "meta-1",
					movieId: null,
					episodeId: "ep-2",
					duration: 1200,
					isDefault: true,
					updatedAt: new Date("2026-01-01T00:00:00Z"),
				},
			],
			seasons: [{ id: "season-1", metadataId: "meta-1", seasonNumber: 1 }],
			episodes: [
				{ id: "ep-1", seasonId: "season-1", episodeNumber: 1, absoluteNumber: null, title: "Pilot", episodeType: "regular" },
				{ id: "ep-2", seasonId: "season-1", episodeNumber: 2, absoluteNumber: null, title: "Second", episodeType: "regular" },
			],
		});
	}

	test("recommends the second episode when its newer row has position zero", () => {
		const data = twoEpisodeShow([
			episodeProgress("ep-1", "file-1", { position: 1200, completed: true, updatedAt: "2026-01-01T00:00:00Z" }),
			episodeProgress("ep-2", "file-2", { position: 0, completed: false, updatedAt: "2026-01-02T00:00:00Z" }),
		]);

		const items = buildContinueWatching(data, 12, 120);

		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			mediaFileId: "file-2",
			episode: { title: "Second", episodeNumber: 2 },
			position: 0,
			progressPercent: 0,
		});
	});

	test("resumes the second episode at its saved position when that position is below the threshold", () => {
		const data = twoEpisodeShow([
			episodeProgress("ep-1", "file-1", { position: 1200, completed: true, updatedAt: "2026-01-01T00:00:00Z" }),
			episodeProgress("ep-2", "file-2", { position: 5, completed: false, updatedAt: "2026-01-02T00:00:00Z" }),
		]);

		const items = buildContinueWatching(data, 12, 120);

		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ mediaFileId: "file-2", episode: { episodeNumber: 2 }, position: 5 });
	});

	test("keeps hiding a low-progress episode with no completed predecessor", () => {
		const data = twoEpisodeShow([episodeProgress("ep-2", "file-2", { position: 5, completed: false, updatedAt: "2026-01-02T00:00:00Z" })]);

		expect(buildContinueWatching(data, 12, 120)).toEqual([]);
	});

	test("brings a dismissed show back when the low-progress row is newer than the dismissal", () => {
		const data = twoEpisodeShow([
			episodeProgress("ep-1", "file-1", {
				position: 1200,
				completed: true,
				updatedAt: "2026-01-01T00:00:00Z",
				dismissedAt: "2026-01-03T00:00:00Z",
			}),
			episodeProgress("ep-2", "file-2", {
				position: 0,
				completed: false,
				updatedAt: "2026-01-04T00:00:00Z",
				dismissedAt: "2026-01-03T00:00:00Z",
			}),
		]);

		const items = buildContinueWatching(data, 12, 120);

		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ mediaFileId: "file-2", position: 0 });
	});
});

/** Three in-progress movies with independent watched and library-added dates. */
function sortedMovies(dismissedId?: string, resumedId?: string): ContinueWatchingData {
	const titles = [
		{ id: "meta-c", title: "Charlie", watched: "2026-01-04T00:00:00Z", added: "2026-01-01T00:00:00Z" },
		{ id: "meta-a", title: "Alpha", watched: "2026-01-02T00:00:00Z", added: "2026-01-04T00:00:00Z" },
		{ id: "meta-b", title: "Bravo", watched: "2026-01-03T00:00:00Z", added: "2026-01-02T00:00:00Z" },
	];

	return createData({
		progressRows: titles.map(({ id, watched }) => ({
			mediaFileId: `file-${id}`,
			metadataId: id,
			movieId: `movie-${id}`,
			episodeId: null,
			position: 300,
			duration: 1000,
			completed: false,
			audioStreamIndex: null,
			subtitleId: null,
			updatedAt: new Date(id === resumedId ? "2026-01-06T00:00:00Z" : watched),
			...(id === dismissedId ? { dismissedAt: new Date("2026-01-05T00:00:00Z") } : {}),
		})),
		metadataList: titles.map(({ id, title, added }) => ({
			id,
			title,
			type: "movie" as const,
			numberingMode: null,
			addedAt: new Date(added),
		})),
	});
}

function ids(items: Array<{ metadata: { id: string } }>): string[] {
	return items.map((item) => item.metadata.id);
}

describe("continue watching builder: server-side sorting", () => {
	test("keeps the most recently watched first when no sort is requested", () => {
		const items = buildContinueWatching(sortedMovies(), 12);

		expect(ids(items)).toEqual(["meta-c", "meta-b", "meta-a"]);
		expect(items.map((item) => item.pinned)).toEqual([false, false, false]);
	});

	test("sorts titles alphabetically in ascending and descending order", () => {
		const data = sortedMovies();

		expect(ids(buildContinueWatching(data, 12, 0, { sort: { sortBy: "title" } }))).toEqual(["meta-a", "meta-b", "meta-c"]);
		expect(ids(buildContinueWatching(data, 12, 0, { sort: { sortBy: "title", sortOrder: "desc" } }))).toEqual([
			"meta-c",
			"meta-b",
			"meta-a",
		]);
	});

	test("sorts by library add date in ascending and descending order", () => {
		const data = sortedMovies();

		expect(ids(buildContinueWatching(data, 12, 0, { sort: { sortBy: "addedAt" } }))).toEqual(["meta-a", "meta-b", "meta-c"]);
		expect(ids(buildContinueWatching(data, 12, 0, { sort: { sortBy: "addedAt", sortOrder: "asc" } }))).toEqual([
			"meta-c",
			"meta-b",
			"meta-a",
		]);
	});

	test("sorts by last watched in ascending and descending order", () => {
		const data = sortedMovies();

		expect(ids(buildContinueWatching(data, 12, 0, { sort: { sortBy: "lastWatched" } }))).toEqual(["meta-c", "meta-b", "meta-a"]);
		expect(ids(buildContinueWatching(data, 12, 0, { sort: { sortBy: "lastWatched", sortOrder: "asc" } }))).toEqual([
			"meta-a",
			"meta-b",
			"meta-c",
		]);
	});

	test("lists pinned titles first and marks only those titles as pinned", () => {
		const items = buildContinueWatching(sortedMovies(), 12, 0, { pinnedIds: ["meta-a"] });

		expect(ids(items)).toEqual(["meta-a", "meta-c", "meta-b"]);
		expect(items.map((item) => item.pinned)).toEqual([true, false, false]);
	});

	test("sorts within the pinned group by the requested key", () => {
		const items = buildContinueWatching(sortedMovies(), 12, 0, {
			sort: { sortBy: "title" },
			pinnedIds: ["meta-c", "meta-a"],
		});

		expect(ids(items)).toEqual(["meta-a", "meta-c", "meta-b"]);
	});

	test("breaks equal sort keys by title id in both directions", () => {
		const tied = createData({
			progressRows: ["meta-z", "meta-a"].map((id) => ({
				mediaFileId: `file-${id}`,
				metadataId: id,
				movieId: `movie-${id}`,
				episodeId: null,
				position: 300,
				duration: 1000,
				completed: false,
				audioStreamIndex: null,
				subtitleId: null,
				updatedAt: new Date("2026-01-04T00:00:00Z"),
			})),
			metadataList: ["meta-z", "meta-a"].map((id) => ({
				id,
				title: "Same",
				type: "movie" as const,
				numberingMode: null,
				addedAt: new Date("2026-01-01T00:00:00Z"),
			})),
		});

		expect(ids(buildContinueWatching(tied, 12))).toEqual(["meta-a", "meta-z"]);
		expect(ids(buildContinueWatching(tied, 12, 0, { sort: { sortBy: "title", sortOrder: "desc" } }))).toEqual(["meta-a", "meta-z"]);
	});

	test("keeps dismissed titles hidden under title sorting", () => {
		const items = buildContinueWatching(sortedMovies("meta-c"), 12, 0, { sort: { sortBy: "title" } });

		expect(ids(items)).toEqual(["meta-a", "meta-b"]);
	});
});

describe("continue watching builder: dismissed titles", () => {
	test("hides a paused title by default", () => {
		expect(ids(buildContinueWatching(sortedMovies("meta-c"), 12))).toEqual(["meta-b", "meta-a"]);
	});

	test("includes a paused title with its literal ISO stamp when asked", () => {
		const items = buildContinueWatching(sortedMovies("meta-c"), 12, 0, { includeDismissed: true });

		expect(ids(items)).toEqual(["meta-c", "meta-b", "meta-a"]);
		expect(items[0]).toMatchObject({ metadata: { id: "meta-c" }, dismissedAt: "2026-01-05T00:00:00.000Z" });
		expect(items[1]).not.toHaveProperty("dismissedAt");
		expect(items[2]).not.toHaveProperty("dismissedAt");
	});

	test("sorts paused titles by the requested key alongside the rest", () => {
		const data = sortedMovies("meta-c");

		expect(ids(buildContinueWatching(data, 12, 0, { sort: { sortBy: "title" }, includeDismissed: true }))).toEqual([
			"meta-a",
			"meta-b",
			"meta-c",
		]);
		expect(ids(buildContinueWatching(data, 12, 0, { sort: { sortBy: "addedAt", sortOrder: "asc" }, includeDismissed: true }))).toEqual([
			"meta-c",
			"meta-b",
			"meta-a",
		]);
	});

	test("keeps a pinned paused title first with both flags set", () => {
		const items = buildContinueWatching(sortedMovies("meta-c"), 12, 0, {
			sort: { sortBy: "title" },
			pinnedIds: ["meta-c"],
			includeDismissed: true,
		});

		expect(ids(items)).toEqual(["meta-c", "meta-a", "meta-b"]);
		expect(items[0]).toMatchObject({ pinned: true, dismissedAt: "2026-01-05T00:00:00.000Z" });
		expect(items.map((item) => item.pinned)).toEqual([true, false, false]);
	});

	test("applies the same limit after adding paused titles", () => {
		expect(ids(buildContinueWatching(sortedMovies("meta-c"), 2, 0, { includeDismissed: true }))).toEqual(["meta-c", "meta-b"]);
	});

	test("does not stamp a title that was played after its dismissal", () => {
		const items = buildContinueWatching(sortedMovies("meta-c", "meta-c"), 12, 0, { includeDismissed: true });

		expect(items[0]).toMatchObject({ metadata: { id: "meta-c" } });
		expect(items[0]).not.toHaveProperty("dismissedAt");
	});
});

describe("continue watching builder: wide series", () => {
	test("offers the episode after a finished episode in a 300-episode series", () => {
		const seasons = Array.from({ length: 10 }, (_season, index) => ({
			id: `season-${index + 1}`,
			metadataId: "meta-series",
			seasonNumber: index + 1,
		}));
		const episodes = Array.from({ length: 300 }, (_episode, index) => ({
			id: `ep-${index}`,
			seasonId: `season-${1 + Math.floor(index / 30)}`,
			episodeNumber: (index % 30) + 1,
			absoluteNumber: index + 1,
			title: `Episode ${index}`,
			episodeType: "episode",
		}));
		const mediaFiles = Array.from({ length: 300 }, (_file, index) => ({
			id: `file-${index}`,
			metadataId: "meta-series",
			movieId: null,
			episodeId: `ep-${index}`,
			duration: 1200,
			isDefault: true,
			updatedAt: new Date("2026-01-01T00:00:00Z"),
		}));
		const data = createData({
			progressRows: [
				{
					mediaFileId: "file-150",
					metadataId: "meta-series",
					movieId: null,
					episodeId: "ep-150",
					position: 1200,
					duration: 1200,
					completed: true,
					audioStreamIndex: null,
					subtitleId: null,
					updatedAt: new Date("2026-01-02T00:00:00Z"),
				},
			],
			metadataList: [
				{ id: "meta-series", title: "Series", type: "tv_show", numberingMode: null, addedAt: new Date("2026-01-01T00:00:00Z") },
			],
			mediaFiles,
			seasons,
			episodes: episodes.toReversed(),
		});

		const items = buildContinueWatching(data, 12);

		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			mediaFileId: "file-151",
			episode: { title: "Episode 151", episodeNumber: 2, seasonNumber: 6, absoluteNumber: 152 },
			position: 0,
		});
		expect(items[0]).not.toHaveProperty("updatedAt");
		expect(items[0]).not.toHaveProperty("addedAt");
	});
});
