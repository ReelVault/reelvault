// awaits: sequential-file — profiles and media rows are written before each check
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { profilesRepository } from "@/repositories/profiles.repository";
import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { insertProfilePolicies, insertProfiles, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { assertSegmentAccess } from "./session-access.guard";

const { client } = useTestDatabase();
let mediaFileId = "";

beforeEach(async () => {
	for (const id of ["profile-blocked", "profile-free"]) profilesRepository.invalidateCached(id);
	await insertUsers(client(), { id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true });
	await insertProfilePolicies(client(), { id: "policy-block", name: "No playback", rules: { "playback.block": true } });
	await insertProfiles(client(), [
		{ id: "profile-blocked", userId: "user-1", name: "Blocked", policyId: "policy-block" },
		{ id: "profile-free", userId: "user-1", name: "Free" },
	]);
	mediaFileId = await insertMovieMediaFile(client(), "/media/film.mkv", "movie-film");
});

afterEach(() => {
	for (const id of ["profile-blocked", "profile-free"]) profilesRepository.invalidateCached(id);
});

describe("assertSegmentAccess", () => {
	test("refuses every segment of a session whose profile may no longer play, and keeps serving an unrestricted one", async () => {
		const blocked = { mediaFileId, profileId: "profile-blocked" };

		await expect(assertSegmentAccess(blocked, "session-blocked", "user-1")).rejects.toMatchObject({ code: "profile.playback_blocked" });
		await expect(assertSegmentAccess(blocked, "session-blocked", "user-1")).rejects.toMatchObject({ code: "profile.playback_blocked" });
		await expect(assertSegmentAccess({ mediaFileId, profileId: "profile-free" }, "session-free", "user-1")).resolves.toBeUndefined();
	});
});
