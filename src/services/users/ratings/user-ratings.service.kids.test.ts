// awaits: sequential-file — the policy and title rows are written before each rating write
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	clearPolicyState,
	insertPolicyProfiles,
	RESTRICTED_PROFILE_IDS,
	setContentRating,
} from "../../../../tests/helpers/kids-policy.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { userRatingsService } from "./user-ratings.service";

const { client } = useTestDatabase();

beforeEach(async () => {
	await insertPolicyProfiles(client());
	await setContentRating(client(), "movie-r", "R");
});

afterEach(clearPolicyState);

test.each(RESTRICTED_PROFILE_IDS)("%s cannot rate a title above its ceiling", async (profileId) => {
	await expect(userRatingsService.rate({ metadataId: "movie-r", rating: 2, ratingValue: 8 }, profileId)).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: "movie-r" },
	});

	const stored = await userRatingsService.getRatings({}, profileId);

	expect(stored.data).toEqual([]);
	expect(stored.total).toBe(0);
});

test("an unrestricted profile rates a title above any ceiling", async () => {
	const rating = await userRatingsService.rate({ metadataId: "movie-r", rating: 2, ratingValue: 8 }, "profile-adult");

	expect(rating).toMatchObject({ metadataId: "movie-r", rating: 2, ratingValue: 8 });

	const stored = await userRatingsService.getRatings({}, "profile-adult");

	expect(stored.data).toEqual([expect.objectContaining({ profileId: "profile-adult", metadataId: "movie-r", rating: 2, ratingValue: 8 })]);
});
