import type { UpdateContinueWatchingState } from "@reelvault/sdk/common";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { playbackRepository } from "@/repositories/playback/playback.repository";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { invalidateProfileCaches } from "@/services/users/profiles/cache-invalidation.cache";
import { assertMetadataExists } from "@/services/users/profiles/metadata-existence.utils";
import { assertProfileId } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely, type SafeExecuteContext } from "@/utils/safe-execute/safe-execute.utils";

const serviceContext: SafeExecuteContext = {
	serviceName: "PlaybackProgressService",
	logger: createLogger("PlaybackProgressService"),
};

/**
 * Applies the Continue Watching state patch: hides or restores the title and/or sets its pin.
 * The schema guarantees at least one field; both writes share one immediate transaction, so a
 * combined patch lands whole or not at all, and a retry of either write is safe.
 */
export async function updateContinueWatchingState(
	metadataId: string,
	state: UpdateContinueWatchingState,
	profileId?: string,
): Promise<{ success: true }> {
	return await runSafely(serviceContext, "updateContinueWatchingState", async () => {
		assertProfileId(profileId);
		// awaits: sequential — an unknown title is refused before the patch transaction starts
		await assertMetadataExists([metadataId]);

		await databaseFactory.transaction(
			async (tx) => {
				if (state.dismissed !== undefined) {
					if (state.dismissed) {
						await playbackRepository.dismissContinueWatching(profileId, metadataId, tx);
					} else {
						await playbackRepository.restoreContinueWatching(profileId, metadataId, tx);
					}
				}
				if (state.pinned !== undefined) {
					await profilePreferencesRepository.setContinueWatchingPin({ profileId, metadataId, pinned: state.pinned, tx });
				}
			},
			{ immediate: true },
		);

		// The pin write joined the caller's transaction, so its cache drops only now that it committed.
		if (state.pinned !== undefined) profilePreferencesRepository.invalidateProfile(profileId);
		invalidateProfileCaches(profileId, "bodies");

		return { success: true };
	});
}
