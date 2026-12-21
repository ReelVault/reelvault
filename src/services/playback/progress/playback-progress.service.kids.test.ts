// awaits: sequential-file — the policy and title rows are written before each batch write
import { afterEach, beforeEach, expect, test } from "bun:test";

import { unitOfWorkRepository } from "@/repositories/shared/unit-of-work.repository";

import {
	clearPolicyState,
	insertPolicyProfiles,
	RESTRICTED_PROFILE_IDS,
	setContentRating,
} from "../../../../tests/helpers/kids-policy.fixture";
import {
	insertPlaybackProgress,
	selectMediaFiles,
	selectPlaybackProgress,
	selectWatchedHistory,
} from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { createPlaybackProgressService } from "./playback-progress.service";

const { client } = useTestDatabase();

/** The realtime publisher leaves the process only in the app; the stored rows are what this file checks. */
function createService() {
	return createPlaybackProgressService({
		publisher: { publishUpdate: () => undefined },
		runTransaction: (work) => unitOfWorkRepository.run(work),
	});
}

/** The media file `setContentRating` created for the title. */
async function mediaFileIdOf(metadataId: string): Promise<string> {
	const file = (await selectMediaFiles(client())).find((row) => row.metadataId === metadataId);
	if (!file) throw new Error(`Expected a media file for ${metadataId}`);

	return file.id;
}

beforeEach(async () => {
	await insertPolicyProfiles(client());
	await setContentRating(client(), "movie-g", "G");
	await setContentRating(client(), "movie-r", "R");
});

afterEach(clearPolicyState);

test.each(RESTRICTED_PROFILE_IDS)("%s cannot mark a title above its ceiling watched", async (profileId) => {
	const fileId = await mediaFileIdOf("movie-r");

	await expect(createService().setWatchStateBulk({ ids: [fileId], watched: true }, profileId)).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: "movie-r" },
	});

	expect(await selectPlaybackProgress(client())).toEqual([]);
	expect(await selectWatchedHistory(client())).toEqual([]);
});

test("a batch naming one title above the ceiling leaves the allowed title unwritten too", async () => {
	const [allowedFileId, blockedFileId] = await Promise.all([mediaFileIdOf("movie-g"), mediaFileIdOf("movie-r")]);

	await expect(
		createService().setWatchStateBulk({ ids: [allowedFileId, blockedFileId], watched: true }, "profile-kids"),
	).rejects.toMatchObject({ code: "entity.not_found", params: { entityType: "Metadata", entityId: "movie-r" } });

	expect(await selectPlaybackProgress(client())).toEqual([]);
	expect(await selectWatchedHistory(client())).toEqual([]);
});

test("an unrestricted profile marks a title above any ceiling watched", async () => {
	const fileId = await mediaFileIdOf("movie-r");

	await expect(createService().setWatchStateBulk({ ids: [fileId], watched: true }, "profile-adult")).resolves.toEqual({
		updated: 1,
	});

	expect(await selectPlaybackProgress(client())).toEqual([
		expect.objectContaining({ profileId: "profile-adult", mediaFileId: fileId, position: 0, duration: 0, completed: true }),
	]);
	expect(await selectWatchedHistory(client())).toEqual([
		expect.objectContaining({ profileId: "profile-adult", mediaFileId: fileId, durationWatched: 0, isFullWatch: true }),
	]);
});

test("a restricted profile still marks a title above its ceiling unwatched", async () => {
	const fileId = await mediaFileIdOf("movie-r");
	await insertPlaybackProgress(client(), {
		profileId: "profile-kids",
		mediaFileId: fileId,
		position: 600,
		duration: 1000,
		completed: false,
	});

	await expect(createService().setWatchStateBulk({ ids: [fileId], watched: false }, "profile-kids")).resolves.toEqual({
		updated: 1,
	});

	expect(await selectPlaybackProgress(client())).toEqual([]);
});

test("playback progress refuses a title above the profile ceiling as a missing title", async () => {
	await expect(createService().getPlaybackProgress("movie-r", "profile-kids")).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: "movie-r" },
	});
});

test("smart play refuses a title above the profile ceiling as a missing title", async () => {
	await expect(createService().getSmartPlay("movie-r", "profile-kids")).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: "movie-r" },
	});
});

test("playback overview refuses a title above the profile ceiling as a missing title", async () => {
	await expect(createService().getPlaybackOverview("movie-r", "profile-kids")).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: "movie-r" },
	});
});

test("a restricted profile reads progress and smart play of a title inside its ceiling", async () => {
	const service = createService();
	const fileId = await mediaFileIdOf("movie-g");
	const progress = await service.getPlaybackProgress("movie-g", "profile-kids");
	const smartPlay = await service.getSmartPlay("movie-g", "profile-kids");

	expect(progress.status).toBe("unwatched");
	expect(smartPlay.suggestion?.mediaFileId).toBe(fileId);
});
