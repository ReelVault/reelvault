import type { ProfilePreferences, UpdateProfilePreferences } from "@reelvault/sdk/common";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";

/** Effective preferences: the administrator defaults layered with this profile's stored overrides. */
export async function readProfilePreferences(profileId: string): Promise<ProfilePreferences> {
	return await profilePreferencesRepository.getEffective({ profileId });
}

/** Persists a partial delta; values equal to a default prune the stored override. */
export async function saveProfilePreferences(profileId: string, body: UpdateProfilePreferences): Promise<ProfilePreferences> {
	return await profilePreferencesRepository.applyUpdate({ profileId, body });
}

/** Removes every stored override so the profile falls back to the administrator defaults. */
export async function clearProfilePreferences(profileId: string): Promise<ProfilePreferences> {
	return await profilePreferencesRepository.reset({ profileId });
}

/** Replaces the target profile's overrides with a copy of the source profile's. */
export async function copyProfilePreferences(sourceProfileId: string, targetProfileId: string): Promise<ProfilePreferences> {
	return await profilePreferencesRepository.copyFrom({ sourceProfileId, targetProfileId });
}
