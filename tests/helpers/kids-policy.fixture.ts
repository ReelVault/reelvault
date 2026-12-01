import { eq } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { insertMovieMediaFile } from "./media.fixture";
import { insertProfiles, insertUsers, type TestClient } from "./rows.fixture";

/** Shared catalog for rating-policy tests: one G title, one R title, kids/adult/capped profiles. */
export async function seedRatedTitles(client: TestClient): Promise<{ gFile: string; rFile: string }> {
	await insertUsers(client, [
		{ id: "user-1", name: "Kid", email: "kid@example.com", emailVerified: true },
		{ id: "user-2", name: "Adult", email: "adult@example.com", emailVerified: true },
	]);
	await insertProfiles(client, [
		{ id: "profile-kids", userId: "user-1", name: "Kids", kids: true },
		{ id: "profile-adult", userId: "user-2", name: "Adult", kids: false },
		{ id: "profile-capped", userId: "user-2", name: "Capped", kids: false, ratingCeiling: "PG" },
	]);
	const gFile = await insertMovieMediaFile(client, "/movies/g.mkv", "movie-g");
	const rFile = await insertMovieMediaFile(client, "/movies/r.mkv", "movie-r");
	await client.update(schema.metadata).set({ contentRating: "G", title: "Matrix G" }).where(eq(schema.metadata.id, "movie-g"));
	await client.update(schema.metadata).set({ contentRating: "R", title: "Matrix R" }).where(eq(schema.metadata.id, "movie-r"));

	return { gFile, rFile };
}
