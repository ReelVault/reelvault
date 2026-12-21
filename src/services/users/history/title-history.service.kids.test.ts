// awaits: sequential-file — the policy and title rows are written before each read or refused write
import { afterEach, beforeEach, expect, test } from "bun:test";

import {
	clearPolicyState,
	insertPolicyProfiles,
	POLICY_PROFILE_IDS,
	RESTRICTED_PROFILE_IDS,
	setContentRating,
} from "../../../../tests/helpers/kids-policy.fixture";
import { insertWatchedHistory, selectMediaFiles, selectWatchedHistory } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { titleHistoryService } from "./title-history.service";

const { client } = useTestDatabase();

/** The media file `setContentRating` created for the title, which a manual viewing attaches to. */
async function mediaFileIdOf(metadataId: string): Promise<string> {
	const file = (await selectMediaFiles(client())).find((row) => row.metadataId === metadataId);
	if (!file) throw new Error(`Expected a media file for ${metadataId}`);

	return file.id;
}

beforeEach(async () => {
	await insertPolicyProfiles(client());
	await setContentRating(client(), "movie-r", "R");
});

afterEach(clearPolicyState);

test("a restricted profile sees no history for a title above its ceiling", async () => {
	const mediaFileId = await mediaFileIdOf("movie-r");
	await insertWatchedHistory(
		client(),
		POLICY_PROFILE_IDS.map((profileId) => ({
			id: `${profileId}-rating-r`,
			profileId,
			mediaFileId,
			durationWatched: 600,
			isFullWatch: true,
			watchedAt: new Date("2026-01-01T00:00:00Z"),
		})),
	);

	for (const profileId of RESTRICTED_PROFILE_IDS) {
		await expect(titleHistoryService.getHistory("movie-r", profileId, { limit: 1 })).rejects.toMatchObject({
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "movie-r" },
		});
	}

	const adult = await titleHistoryService.getHistory("movie-r", "profile-adult", { limit: 1 });

	expect(adult.playCount).toBe(1);
});

test.each(RESTRICTED_PROFILE_IDS)("%s cannot record a viewing for a title above its ceiling", async (profileId) => {
	const mediaFileId = await mediaFileIdOf("movie-r");

	await expect(titleHistoryService.addViewing("movie-r", { mediaFileId }, profileId)).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: "movie-r" },
	});

	expect(await selectWatchedHistory(client())).toEqual([]);
});

test("an unrestricted profile records a viewing for a title above any ceiling", async () => {
	const mediaFileId = await mediaFileIdOf("movie-r");

	await expect(titleHistoryService.addViewing("movie-r", { mediaFileId }, "profile-adult")).resolves.toEqual({ success: true });

	expect(await selectWatchedHistory(client())).toEqual([
		expect.objectContaining({ profileId: "profile-adult", mediaFileId, durationWatched: 0, isFullWatch: true }),
	]);
});
