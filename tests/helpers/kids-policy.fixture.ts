import { eq } from "drizzle-orm";

import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilePoliciesRepository } from "@/repositories/users/profiles/profile-policies.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";

import { insertMovieMediaFile } from "./media.fixture";
import { insertProfilePolicies, insertProfiles, insertUsers, type TestClient } from "./rows.fixture";

/** Profiles used by rating-policy tests: a Kids policy, an unrestricted adult and a second capped policy. */
export const POLICY_PROFILE_IDS = ["profile-kids", "profile-adult", "profile-capped"];
export const RESTRICTED_PROFILE_IDS = ["profile-kids", "profile-capped"];

/** Ratings at or below PG on both US scales: what the Kids and Capped policies allow. */
export const UP_TO_PG = ["G", "PG", "TV-Y", "TV-Y7", "TV-G", "TV-PG"];

export function clearPolicyState(): void {
	systemSettingsStore.clearRuntimeValues();
	for (const id of POLICY_PROFILE_IDS) profilesRepository.invalidateCached(id);
	profilePoliciesRepository.invalidate();
}

export async function insertPolicyProfiles(client: TestClient): Promise<void> {
	await insertUsers(client, [
		{ id: "user-1", name: "Kid", email: "kid@example.com", emailVerified: true },
		{ id: "user-2", name: "Adult", email: "adult@example.com", emailVerified: true },
	]);
	const restricted = { "content.restrictRatings": true, "content.allowedRatings": UP_TO_PG, "content.includeUnrated": false };
	await insertProfilePolicies(client, [
		{ id: "policy-kids", name: "Kids", rules: { ...restricted, "profiles.lockSwitching": true } },
		{ id: "policy-capped", name: "Capped", rules: restricted },
	]);
	await insertProfiles(client, [
		{ id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids" },
		{ id: "profile-adult", userId: "user-2", name: "Adult" },
		{ id: "profile-capped", userId: "user-2", name: "Capped", policyId: "policy-capped" },
	]);
}

/** Sets a title's rating, creating its media file when the test does not need the file id. */
export async function setContentRating(client: TestClient, id: string, rating: string): Promise<void> {
	await insertMovieMediaFile(client, `/movies/${id}.mkv`, id);
	await client.update(schema.metadata).set({ contentRating: rating }).where(eq(schema.metadata.id, id));
}

/** Shared catalog for rating-policy tests: one G title, one R title, kids/adult/capped profiles. */
export async function seedRatedTitles(client: TestClient): Promise<{ gFile: string; rFile: string }> {
	await insertPolicyProfiles(client);
	const gFile = await insertMovieMediaFile(client, "/movies/g.mkv", "movie-g");
	const rFile = await insertMovieMediaFile(client, "/movies/r.mkv", "movie-r");
	await client.update(schema.metadata).set({ contentRating: "G", title: "Matrix G" }).where(eq(schema.metadata.id, "movie-g"));
	await client.update(schema.metadata).set({ contentRating: "R", title: "Matrix R" }).where(eq(schema.metadata.id, "movie-r"));

	return { gFile, rFile };
}
