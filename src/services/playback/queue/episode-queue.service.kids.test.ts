// awaits: sequential-file — the policy, profile and title rows are written before each read
import { afterEach, beforeEach, expect, test } from "bun:test";

import { profilePoliciesRepository } from "@/repositories/users/profiles/profile-policies.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";

import { UP_TO_PG } from "../../../../tests/helpers/kids-policy.fixture";
import {
	insertEpisodes,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertProfilePolicies,
	insertProfiles,
	insertSeasons,
	insertUsers,
} from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { EpisodeQueueService } from "./episode-queue.service";

const { client } = useTestDatabase();
const now = new Date("2026-11-29T12:00:00.000Z");

beforeEach(async () => {
	await insertUsers(client(), [
		{ id: "user-kids", name: "Kid", email: "kid@example.com", emailVerified: true },
		{ id: "user-adult", name: "Adult", email: "adult@example.com", emailVerified: true },
	]);
	await insertProfilePolicies(client(), {
		id: "policy-kids",
		name: "Kids",
		rules: { "content.restrictRatings": true, "content.allowedRatings": UP_TO_PG, "content.includeUnrated": false },
	});
	await insertProfiles(client(), [
		{ id: "p-kids", userId: "user-kids", name: "Kids", policyId: "policy-kids" },
		{ id: "p-adult", userId: "user-adult", name: "Adult" },
	]);
	await insertLibraries(client(), { id: "lib-tv", name: "TV", type: "tv_shows" });
	await insertMetadata(client(), [
		{ id: "show-hidden", stableKey: "show-hidden", title: "Hidden", type: "tv_show", releaseDate: "2026-01-01", contentRating: "R" },
		{
			id: "show-allowed",
			stableKey: "show-allowed",
			title: "Allowed",
			type: "tv_show",
			releaseDate: "2026-01-01",
			contentRating: "G",
		},
	]);
	await insertSeasons(client(), [
		{ id: "season-hidden", stableKey: "season-hidden", metadataId: "show-hidden", seasonNumber: 1 },
		{ id: "season-allowed", stableKey: "season-allowed", metadataId: "show-allowed", seasonNumber: 1 },
	]);
	await insertEpisodes(client(), [
		{ id: "e-hidden-1", stableKey: "e-hidden-1", seasonId: "season-hidden", episodeNumber: 1, title: "Hidden One" },
		{ id: "e-hidden-2", stableKey: "e-hidden-2", seasonId: "season-hidden", episodeNumber: 2, title: "Hidden Two" },
		{ id: "e-allowed-1", stableKey: "e-allowed-1", seasonId: "season-allowed", episodeNumber: 1, title: "Allowed One" },
	]);
	await insertMediaFiles(client(), [
		{
			id: "mf-hidden-1",
			libraryId: "lib-tv",
			metadataId: "show-hidden",
			episodeId: "e-hidden-1",
			filePath: "/tv/h1.mkv",
			fileName: "h1.mkv",
		},
		{
			id: "mf-hidden-2",
			libraryId: "lib-tv",
			metadataId: "show-hidden",
			episodeId: "e-hidden-2",
			filePath: "/tv/h2.mkv",
			fileName: "h2.mkv",
		},
		{
			id: "mf-allowed-1",
			libraryId: "lib-tv",
			metadataId: "show-allowed",
			episodeId: "e-allowed-1",
			filePath: "/tv/a1.mkv",
			fileName: "a1.mkv",
		},
	]);
});

afterEach(() => {
	profilePoliciesRepository.invalidate();
	for (const id of ["p-kids", "p-adult"]) profilesRepository.invalidateCached(id);
});

test("up-next refuses a series above the profile ceiling as a missing title", async () => {
	await expect(new EpisodeQueueService().getUpNext("show-hidden", "p-kids", 5, now)).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: "show-hidden" },
	});
});

test("series progress refuses a series above the profile ceiling as a missing title", async () => {
	await expect(new EpisodeQueueService().getProgress("show-hidden", "p-kids")).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: "show-hidden" },
	});
});

test("neighbors by series refuses a series above the profile ceiling as a missing title", async () => {
	await expect(new EpisodeQueueService().getNeighbors("show-hidden", "e-hidden-2", "p-kids")).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: "show-hidden" },
	});
});

test("session queue refuses a series above the profile ceiling as a missing title", async () => {
	await expect(new EpisodeQueueService().getSessionQueue("show-hidden", "e-hidden-1", "p-kids")).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: "show-hidden" },
	});
});

test("neighbors by episode refuses an episode of a hidden series as a missing episode", async () => {
	const service = new EpisodeQueueService();

	await expect(service.getNeighborsOfEpisode("e-hidden-2", "p-kids")).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
		params: { entityType: "Episode", entityId: "e-hidden-2" },
	});
});

test("a restricted profile reads up-next, progress and neighbors of a series inside its ceiling", async () => {
	const service = new EpisodeQueueService();
	const progress = await service.getProgress("show-allowed", "p-kids");
	const neighbors = await service.getNeighbors("show-allowed", "e-allowed-1", "p-kids");

	expect((await service.getUpNext("show-allowed", "p-kids", 5, now)).map((entry) => entry.episodeId)).toEqual(["e-allowed-1"]);
	expect(progress).toMatchObject({ metadataId: "show-allowed", watched: 0, total: 1, percent: 0 });
	expect(neighbors).toMatchObject({ metadataId: "show-allowed", episodeId: "e-allowed-1", previous: null, next: null });
	expect((await service.getNeighborsOfEpisode("e-allowed-1", "p-kids")).metadataId).toBe("show-allowed");
});

test("an unrestricted profile reads a series above another profile's ceiling", async () => {
	const service = new EpisodeQueueService();

	expect((await service.getUpNext("show-hidden", "p-adult", 5, now)).map((entry) => entry.episodeId)).toEqual(["e-hidden-1", "e-hidden-2"]);
});
