// awaits: sequential-file — viewings are recorded before the history read
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	clearPolicyState,
	insertPolicyProfiles,
	POLICY_PROFILE_IDS,
	RESTRICTED_PROFILE_IDS,
	setContentRating,
	setKidsCeiling,
} from "../../../tests/helpers/kids-policy.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { titleHistoryService } from "./title-history.service";

const { client } = useTestDatabase();

beforeEach(async () => {
	setKidsCeiling();
	await insertPolicyProfiles(client());
	await setContentRating(client(), "movie-r", "R");

	for (const profileId of POLICY_PROFILE_IDS) await titleHistoryService.addViewing("movie-r", {}, profileId);
});

afterEach(clearPolicyState);

test("a restricted profile sees no history for a title above its ceiling", async () => {
	for (const profileId of RESTRICTED_PROFILE_IDS) {
		await expect(titleHistoryService.getHistory("movie-r", profileId, { limit: 1 })).rejects.toMatchObject({
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "movie-r" },
		});
	}

	const adult = await titleHistoryService.getHistory("movie-r", "profile-adult", { limit: 1 });

	expect(adult.playCount).toBe(1);
});
