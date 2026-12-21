import { afterEach, beforeEach } from "bun:test";

import { systemSettingsStore } from "@/config/system-settings.store";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";

import type { MethodStub } from "./method-stub.helper";
import { insertProfiles, insertVerifiedUser, type TestClient } from "./rows.fixture";

/**
 * The stream-route suites play as the signed-in owner `user-1` through `profile-1`. Call once at the top level of a test
 * file, after `useTestDatabase()`. Before each test the owner and profile are seeded. After each, the stubs, policies and
 * runtime settings the test pushed are restored and the profile caches are cleared.
 */
export function useStreamRouteFixtures(client: () => TestClient): {
	stubs: MethodStub[];
	unregisterPolicies: Array<() => void>;
} {
	const stubs: MethodStub[] = [];
	const unregisterPolicies: Array<() => void> = [];

	beforeEach(async () => {
		profilesRepository.invalidateCached("profile-1");
		await insertVerifiedUser(client(), "user-1", "User");
		await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Ada" });
		// The preference cache is process-wide; a fresh test database must not replay another test's delays.
		await profilePreferencesRepository.reset({ profileId: "profile-1" });
	});

	afterEach(() => {
		for (const stub of stubs.splice(0)) stub.restore();
		for (const unregister of unregisterPolicies.splice(0)) unregister();
		profilesRepository.invalidateCached("profile-1");
		systemSettingsStore.clearRuntimeValues();
	});

	return { stubs, unregisterPolicies };
}
