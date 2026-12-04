import { insertProfiles, insertUsers, type TestClient } from "./rows.fixture";

/** Two accounts: user-1 owns profile-1 and user-2 owns profile-2. */
export async function seedTwoAccounts(client: TestClient): Promise<void> {
	// awaits: sequential — the profiles reference the users written first
	await insertUsers(client, [
		{ id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true },
		{ id: "user-2", name: "Other", email: "other@example.com", emailVerified: true },
	]);
	await insertProfiles(client, [
		{ id: "profile-1", userId: "user-1", name: "Adult" },
		{ id: "profile-2", userId: "user-2", name: "Other" },
	]);
}
