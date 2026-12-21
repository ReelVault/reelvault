import { describe, expect, test } from "bun:test";

import type { DownloadProfilePageRow } from "@/repositories/downloads/downloads.repository";

import { displayOf } from "./download-view.mapper";

const created = new Date("2026-11-01T10:00:00.000Z");

function pageRow(overrides: Partial<DownloadProfilePageRow>): DownloadProfilePageRow {
	return {
		id: "download-1",
		profileId: "profile-1",
		mediaFileId: "file-1",
		quality: "1080p-high",
		status: "completed",
		progressPercent: 100,
		sizeBytes: 4_000_000_000,
		fileName: "movie.mkv",
		errorText: null,
		createdAt: created,
		updatedAt: created,
		metadataId: "meta-1",
		mediaType: "movie",
		title: "Dune",
		seasonNumber: null,
		episodeNumber: null,
		episodeTitle: null,
		...overrides,
	};
}

describe("displayOf", () => {
	test("labels a movie download with its title and no episode fields", () => {
		const display = displayOf(pageRow({ mediaType: "movie", title: "Dune", fileName: "dune.2021.mkv" }));

		expect(display).toEqual({
			type: "movie",
			mediaType: "movie",
			title: "Dune",
			seasonNumber: null,
			episodeNumber: null,
			episodeTitle: null,
		});
	});

	test("labels a TV download as a series with its season, episode and episode title", () => {
		const display = displayOf(
			pageRow({
				mediaType: "tv_show",
				title: "Severance",
				seasonNumber: 1,
				episodeNumber: 3,
				episodeTitle: "In Perpetuity",
				fileName: "severance.s01e03.mkv",
			}),
		);

		expect(display).toEqual({
			type: "series",
			mediaType: "tv_show",
			title: "Severance",
			seasonNumber: 1,
			episodeNumber: 3,
			episodeTitle: "In Perpetuity",
		});
	});

	test("falls back to the file name, then the job id, when the title is gone", () => {
		expect(displayOf(pageRow({ title: null, fileName: "orphan-movie.mkv" }))).toEqual({
			type: "movie",
			mediaType: "movie",
			title: "orphan-movie.mkv",
			seasonNumber: null,
			episodeNumber: null,
			episodeTitle: null,
		});
		expect(displayOf(pageRow({ title: null, fileName: null }))).toMatchObject({ title: "download-1" });
	});
});
