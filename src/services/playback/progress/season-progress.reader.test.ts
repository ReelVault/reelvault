import { afterEach, beforeEach, expect, test } from "bun:test";

import { clearPolicyState, insertPolicyProfiles } from "../../../../tests/helpers/kids-policy.fixture";
import {
	insertEpisodes,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertPlaybackProgress,
	insertSeasons,
} from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { getSeasonProgresses } from "./season-progress.reader";

const { client } = useTestDatabase();

beforeEach(async () => {
	await insertPolicyProfiles(client());
});

afterEach(clearPolicyState);

/** One season with two regular episodes that have files; the first episode is watched, the second is in progress. */
async function seedSeasonWithProgress({
	metadataId,
	metadataType = "tv_show",
	contentRating = "G",
	seasonId = "season-1",
}: {
	metadataId: string;
	metadataType?: "movie" | "tv_show";
	contentRating?: string;
	seasonId?: string;
}): Promise<void> {
	await insertMetadata(client(), {
		id: metadataId,
		stableKey: metadataId,
		title: `Title ${metadataId}`,
		type: metadataType,
		releaseDate: "2026-01-01",
		contentRating,
	});
	await insertSeasons(client(), { id: seasonId, stableKey: seasonId, metadataId, seasonNumber: 1 });
	const [library] = await insertLibraries(client(), { name: `Shows ${seasonId}`, type: "tv_shows" });
	if (!library) throw new Error("Expected the library insert to return a row");

	const episodes = await insertEpisodes(client(), [
		{ id: `${seasonId}-e1`, stableKey: `${seasonId}-e1`, seasonId, episodeNumber: 1, title: "One" },
		{ id: `${seasonId}-e2`, stableKey: `${seasonId}-e2`, seasonId, episodeNumber: 2, title: "Two" },
	]);
	for (const [index, episode] of episodes.entries()) {
		const [file] = await insertMediaFiles(client(), {
			libraryId: library.id,
			metadataId,
			episodeId: episode.id,
			filePath: `/tv/${metadataId}/${episode.id}.mkv`,
			fileName: `${episode.id}.mkv`,
			duration: 1000,
		});
		if (!file) throw new Error("Expected the media file insert to return a row");

		await insertPlaybackProgress(client(), {
			profileId: "profile-adult",
			mediaFileId: file.id,
			position: index === 0 ? 1000 : 100,
			duration: 1000,
			completed: index === 0,
		});
	}
}

test("counts a threaded season's watched episodes", async () => {
	await seedSeasonWithProgress({ metadataId: "show-1" });

	const progress = await getSeasonProgresses(["season-1"], "profile-adult", new Map([["season-1", "show-1"]]));

	expect(progress.get("season-1")).toEqual({ watchedCount: 1, totalCount: 2, percent: 50 });
});

test("counts nothing for a season whose title is typed movie even when the season row is threaded", async () => {
	await seedSeasonWithProgress({ metadataId: "movie-1", metadataType: "movie" });

	const progress = await getSeasonProgresses(["season-1"], "profile-adult", new Map([["season-1", "movie-1"]]));

	expect(progress.get("season-1")).toEqual({ watchedCount: 0, totalCount: 0, percent: null });
});

test("counts nothing for a restricted profile whose ceiling hides the threaded season's title", async () => {
	await seedSeasonWithProgress({ metadataId: "show-r", contentRating: "R" });
	const threaded = new Map([["season-1", "show-r"]]);

	const kids = await getSeasonProgresses(["season-1"], "profile-kids", threaded);
	const adult = await getSeasonProgresses(["season-1"], "profile-adult", threaded);

	expect(kids.get("season-1")).toEqual({ watchedCount: 0, totalCount: 0, percent: null });
	expect(adult.get("season-1")).toEqual({ watchedCount: 1, totalCount: 2, percent: 50 });
});

test("reads the season row when the caller threads no title id", async () => {
	await seedSeasonWithProgress({ metadataId: "show-1" });

	const progress = await getSeasonProgresses(["season-1"], "profile-adult");

	expect(progress.get("season-1")).toEqual({ watchedCount: 1, totalCount: 2, percent: 50 });
});

test("reads the seasons of a page whose caller threads only some title ids", async () => {
	await seedSeasonWithProgress({ metadataId: "show-1", seasonId: "season-1" });
	await seedSeasonWithProgress({ metadataId: "show-2", seasonId: "season-2" });

	const progress = await getSeasonProgresses(["season-1", "season-2"], "profile-adult", new Map([["season-1", "show-1"]]));

	expect(progress.get("season-1")).toEqual({ watchedCount: 1, totalCount: 2, percent: 50 });
	expect(progress.get("season-2")).toEqual({ watchedCount: 1, totalCount: 2, percent: 50 });
});
