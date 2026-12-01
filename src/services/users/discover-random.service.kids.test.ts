// awaits: sequential-file — each pick reads the ratings seeded by the setup
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	clearPolicyState,
	insertPolicyProfiles,
	RESTRICTED_PROFILE_IDS,
	setContentRating,
	setKidsCeiling,
} from "../../../tests/helpers/kids-policy.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { pickRandom } from "./discover-random.service";

const { client } = useTestDatabase();

beforeEach(async () => {
	setKidsCeiling();
	await insertPolicyProfiles(client());
});

afterEach(clearPolicyState);

test("a restricted profile never receives the only R-rated title", async () => {
	await setContentRating(client(), "movie-r", "R");

	for (const profileId of RESTRICTED_PROFILE_IDS) {
		await expect(pickRandom({}, profileId)).rejects.toMatchObject({ code: "discover.random.no_candidates" });
	}

	expect((await pickRandom({}, "profile-adult")).id).toBe("movie-r");
});

test("repeated picks for a kids profile always return the G-rated title", async () => {
	await setContentRating(client(), "movie-r", "R");
	await setContentRating(client(), "movie-g", "G");

	for (let attempt = 0; attempt < 12; attempt++) {
		expect((await pickRandom({}, "profile-kids")).id).toBe("movie-g");
	}
});

test("unwatched random picks honor the same ceiling", async () => {
	await setContentRating(client(), "movie-r", "R");

	await expect(pickRandom({ unwatched: true }, "profile-kids")).rejects.toMatchObject({
		code: "discover.random.no_candidates",
		params: { type: "any", unwatched: true },
	});
});
