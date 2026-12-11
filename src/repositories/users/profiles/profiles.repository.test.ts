import { expect, test } from "bun:test";
import { insertProfilePolicies, insertProfiles, insertUsers, selectProfiles } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { profilesRepository } from "./profiles.repository";

const db = useTestDatabase();

test("a profile stores the policy it was created with and an update releases it", async () => {
	await insertUsers(db.client(), { id: "user-kids", name: "Kid", email: "kid@example.test", emailVerified: true });
	await insertProfilePolicies(db.client(), { id: "policy-kids", name: "Kids", rules: { "playback.block": true } });

	const created = await profilesRepository.createAndRead("user-kids", { name: "Kids", policyId: "policy-kids" });
	expect((await selectProfiles(db.client()))[0]?.policyId).toBe("policy-kids");
	await profilesRepository.updateAndRead(created?.id ?? "", { policyId: null });

	expect((await selectProfiles(db.client()))[0]?.policyId).toBeNull();
});

test("a cached profile read started before an update does not keep the pre-update name", async () => {
	await insertUsers(db.client(), { id: "user-cache", name: "Ann", email: "ann-cache@example.test", emailVerified: true });
	await insertProfiles(db.client(), { id: "profile-cache", userId: "user-cache", name: "Ann" });

	const readStartedBeforeUpdate = profilesRepository.findByPrimaryIdCached("profile-cache");
	await profilesRepository.updateAndRead("profile-cache", { name: "Ben" });
	await readStartedBeforeUpdate;

	expect((await profilesRepository.findByPrimaryIdCached("profile-cache"))?.name).toBe("Ben");
});
