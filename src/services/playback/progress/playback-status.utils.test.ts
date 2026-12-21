import { describe, expect, test } from "bun:test";

import { getPlaybackItemStatus } from "./playback-status.utils";

describe("playback item status", () => {
	test("uses the most recently updated version", () => {
		expect(
			getPlaybackItemStatus([
				{
					mediaFileId: "streaming",
					position: 600,
					duration: 1200,
					completed: false,
					updatedAt: "2026-01-02T00:00:00.000Z",
				},
				{
					mediaFileId: "disc",
					position: 1200,
					duration: 1200,
					completed: true,
					updatedAt: "2026-01-01T00:00:00.000Z",
				},
			]),
		).toMatchObject({ status: "in_progress", progress: { mediaFileId: "streaming" } });
	});

	test("treats a saved position in the end credits as watched", () => {
		const result = getPlaybackItemStatus([
			{
				mediaFileId: "file",
				position: 1080,
				duration: 1200,
				completed: false,
				updatedAt: "2026-01-01T00:00:00.000Z",
			},
		]);

		expect(result).toMatchObject({ status: "watched", progress: { mediaFileId: "file", completed: true } });
	});

	test("keeps a saved position before the completion threshold in progress", () => {
		const result = getPlaybackItemStatus([
			{
				mediaFileId: "file",
				position: 1079,
				duration: 1200,
				completed: false,
				updatedAt: "2026-01-01T00:00:00.000Z",
			},
		]);

		expect(result).toMatchObject({ status: "in_progress", progress: { mediaFileId: "file", position: 1079, completed: false } });
	});

	test("reports unwatched while the position is still zero", () => {
		expect(
			getPlaybackItemStatus([
				{
					mediaFileId: "file",
					position: 0,
					duration: 1200,
					completed: false,
					updatedAt: "2026-01-01T00:00:00.000Z",
				},
			]),
		).toMatchObject({
			status: "unwatched",
			progress: { mediaFileId: "file", position: 0, duration: 1200 },
		});
	});

	test("offers the saved position for in-progress playback", () => {
		const result = getPlaybackItemStatus([
			{
				mediaFileId: "file",
				position: 754.5,
				duration: 1200,
				completed: false,
				updatedAt: "2026-01-01T00:00:00.000Z",
			},
		]);

		expect(result.resumePositionSeconds).toBe(754);
	});

	test("starts from the beginning when the item is completed or near the end", () => {
		const completed = getPlaybackItemStatus([
			{
				mediaFileId: "file",
				position: 600,
				duration: 1200,
				completed: true,
				updatedAt: "2026-01-01T00:00:00.000Z",
			},
		]);
		const nearEnd = getPlaybackItemStatus([
			{
				mediaFileId: "file",
				position: 1080,
				duration: 1200,
				completed: false,
				updatedAt: "2026-01-01T00:00:00.000Z",
			},
		]);

		expect(completed.resumePositionSeconds).toBeNull();
		expect(nearEnd.resumePositionSeconds).toBeNull();
	});

	test("starts from the beginning for an unwatched item with no progress", () => {
		expect(getPlaybackItemStatus([]).resumePositionSeconds).toBeNull();
	});
});
