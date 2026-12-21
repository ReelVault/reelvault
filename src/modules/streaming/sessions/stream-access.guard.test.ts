// awaits: sequential-file — profiles and media rows are written before each check
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { insertProfilePolicies, insertProfiles, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { assertActiveStreamAccess } from "./stream-access.guard";

const { client } = useTestDatabase();
const profileIds = ["profile-kids", "profile-adult"];
let fileR = "";
let fileG = "";

beforeEach(async () => {
	for (const id of profileIds) profilesRepository.invalidateCached(id);
	await insertUsers(client(), { id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true });
	await insertProfilePolicies(client(), {
		id: "policy-pg",
		name: "Up to PG",
		rules: { "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "content.includeUnrated": false },
	});
	await insertProfiles(client(), [
		{ id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-pg" },
		{ id: "profile-adult", userId: "user-1", name: "Adult" },
	]);
	fileR = await insertMovieMediaFile(client(), "/media/r.mkv", "movie-r");
	fileG = await insertMovieMediaFile(client(), "/media/g.mkv", "movie-g");
	await client().update(schema.metadata).set({ contentRating: "R" }).where(eq(schema.metadata.id, "movie-r"));
	await client().update(schema.metadata).set({ contentRating: "G" }).where(eq(schema.metadata.id, "movie-g"));
});

afterEach(() => {
	for (const id of profileIds) profilesRepository.invalidateCached(id);
});

describe("assertActiveStreamAccess rating ceiling", () => {
	test("refuses a restricted profile a file whose title is rated above its ceiling", async () => {
		await expect(assertActiveStreamAccess({ userId: "user-1", profileId: "profile-kids", mediaFileId: fileR })).rejects.toMatchObject({
			category: "not_found",
		});
	});

	test("lets a restricted profile open a file within its ceiling and an unrestricted profile open any file", async () => {
		await expect(assertActiveStreamAccess({ userId: "user-1", profileId: "profile-kids", mediaFileId: fileG })).resolves.toBeUndefined();
		await expect(assertActiveStreamAccess({ userId: "user-1", profileId: "profile-adult", mediaFileId: fileR })).resolves.toBeUndefined();
	});

	test("refuses a download of a hidden title as well", async () => {
		await expect(
			assertActiveStreamAccess({ userId: "user-1", profileId: "profile-kids", mediaFileId: fileR, resource: "download" }),
		).rejects.toMatchObject({ category: "not_found" });
	});
});
