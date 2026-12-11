import { afterEach, beforeEach, expect, test } from "bun:test";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { insertProfilePolicies, insertProfiles, insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { isAdminRealtimeSocket } from "./events.routes";

const { client } = useTestDatabase();

beforeEach(async () => {
	await insertUsers(client(), { id: "user-admin", name: "Admin", email: "admin@example.test", emailVerified: true, role: "admin" });
	await insertProfilePolicies(client(), { id: "policy-locked", name: "Locked", rules: { "profiles.lockSwitching": true } });
	await insertProfiles(client(), [
		{ id: "profile-locked", userId: "user-admin", name: "Locked", policyId: "policy-locked" },
		{ id: "profile-open", userId: "user-admin", name: "Open" },
	]);
});

afterEach(() => {
	profilesRepository.invalidateCached("profile-locked");
	profilesRepository.invalidateCached("profile-open");
});

test("an administrator on a profile whose policy locks switching gets no admin-only realtime events", async () => {
	expect(await isAdminRealtimeSocket("admin", "profile-locked")).toBe(false);
});

test("an administrator on an unrestricted profile gets admin-only realtime events", async () => {
	expect(await isAdminRealtimeSocket("admin", "profile-open")).toBe(true);
});

test("a read-only API key gets no admin-only realtime events for an administrator", async () => {
	expect(await isAdminRealtimeSocket("admin", "profile-open", "read_only")).toBe(false);
});
