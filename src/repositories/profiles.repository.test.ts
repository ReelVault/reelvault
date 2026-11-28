import { expect, test } from "bun:test";
import { insertProfiles, insertUsers, selectProfiles } from "../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../tests/helpers/test-database.helper";
import { profilesRepository } from "./profiles.repository";

const db = useTestDatabase();

test("a profile row without the kids flag reads back as a regular profile", async () => {
	await insertUsers(db.client(), { id: "user-default", name: "Ann", email: "ann-default@example.test", emailVerified: true });
	await insertProfiles(db.client(), { id: "profile-default", userId: "user-default", name: "Ann" });

	expect((await selectProfiles(db.client()))[0]?.kids).toBe(false);
});

test("the repository stores the kids flag on create and keeps it on update", async () => {
	await insertUsers(db.client(), { id: "user-kids", name: "Kid", email: "kid@example.test", emailVerified: true });

	const created = await profilesRepository.createAndRead("user-kids", { name: "Kids", kids: true });
	expect(created?.kids).toBe(true);
	await profilesRepository.updateAndRead(created?.id ?? "", { kids: false });

	expect((await selectProfiles(db.client()))[0]?.kids).toBe(false);
});

test("a cached profile read started before an update does not keep the pre-update name", async () => {
	await insertUsers(db.client(), { id: "user-cache", name: "Ann", email: "ann-cache@example.test", emailVerified: true });
	await insertProfiles(db.client(), { id: "profile-cache", userId: "user-cache", name: "Ann" });

	const readStartedBeforeUpdate = profilesRepository.findByPrimaryIdCached("profile-cache");
	await profilesRepository.updateAndRead("profile-cache", { name: "Ben" });
	await readStartedBeforeUpdate;

	expect((await profilesRepository.findByPrimaryIdCached("profile-cache"))?.name).toBe("Ben");
});
