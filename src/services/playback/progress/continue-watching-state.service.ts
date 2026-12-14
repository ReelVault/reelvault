import type { UpdateContinueWatchingState } from "@reelvault/sdk/common";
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
 * The schema guarantees at least one field; both writes are idempotent, so a retry is safe.
 */
export async function updateContinueWatchingState(
	metadataId: string,
	state: UpdateContinueWatchingState,
	profileId?: string,
): Promise<{ success: true }> {
	return await runSafely(serviceContext, "updateContinueWatchingState", async () => {
		assertProfileId(profileId);
		await assertMetadataExists([metadataId]);

		if (state.dismissed !== undefined) {
			if (state.dismissed) {
				await playbackRepository.dismissContinueWatching(profileId, metadataId);
			} else {
				await playbackRepository.restoreContinueWatching(profileId, metadataId);
			}
		}
		if (state.pinned !== undefined) {
			await profilePreferencesRepository.setContinueWatchingPin({ profileId, metadataId, pinned: state.pinned });
		}

		invalidateProfileCaches(profileId, "bodies");

		return { success: true };
	});
}
