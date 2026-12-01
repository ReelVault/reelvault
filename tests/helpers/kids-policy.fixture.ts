import { eq } from "drizzle-orm";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilesRepository } from "@/repositories/profiles.repository";
import { insertMovieMediaFile } from "./media.fixture";
import { insertProfiles, insertUsers, type TestClient } from "./rows.fixture";

/** Profiles used by rating-policy tests: a Kids preset, an unrestricted adult and an explicit ceiling. */
export const POLICY_PROFILE_IDS = ["profile-kids", "profile-adult", "profile-capped"];
export const RESTRICTED_PROFILE_IDS = ["profile-kids", "profile-capped"];

export function setKidsCeiling(rating = "PG"): void {
	systemSettingsStore.setRuntimeValue("profiles.kids.maxContentRating", rating);
}

export function clearPolicyState(): void {
	systemSettingsStore.clearRuntimeValues();
	for (const id of POLICY_PROFILE_IDS) profilesRepository.invalidateCached(id);
}

export async function insertPolicyProfiles(client: TestClient): Promise<void> {
	await insertUsers(client, [
		{ id: "user-1", name: "Kid", email: "kid@example.com", emailVerified: true },
		{ id: "user-2", name: "Adult", email: "adult@example.com", emailVerified: true },
	]);
	await insertProfiles(client, [
		{ id: "profile-kids", userId: "user-1", name: "Kids", kids: true },
		{ id: "profile-adult", userId: "user-2", name: "Adult", kids: false },
		{ id: "profile-capped", userId: "user-2", name: "Capped", kids: false, ratingCeiling: "PG" },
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
