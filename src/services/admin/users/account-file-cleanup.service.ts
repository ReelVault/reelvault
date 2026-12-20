import { downloadsService } from "@/modules/downloads/downloads.service";
import { imageMaintenanceService } from "@/modules/images/image-maintenance.service";
import { imageRepository } from "@/repositories/images/images.repository";
import { findProfilesWithDiscoverActivity } from "@/repositories/users/discover/discover-recommendations.reader";
import { discoverSnapshotStore } from "@/services/users/discover/discover-snapshot.store";
import { errorMessage } from "@/utils/errors/domain.errors";
import { imageIdFromLocalUrl } from "@/utils/images/image-storage.utils";
import { createLogger } from "@/utils/logging/logger.utils";

const logger = createLogger("AccountFileCleanup");

/** Cancels in-flight ffmpeg downloads and removes their rows/artifacts before a profile or account is deleted. */
export async function removeProfileDownloads(profileIds: readonly string[]): Promise<void> {
	await downloadsService.deleteAllForProfiles(profileIds);
}

/**
 * Runs the existing maintenance sweeps once for an account that was just deleted, instead of
 * waiting for their daily or TTL passes. The account and its profiles are already gone: avatar
 * image rows are unreferenced (the cascade leaves them behind), download artifacts have lost
 * their rows and discover snapshots name no active profile, so the same sweeps that clean them
 * later clean them now.
 *
 * Best effort: the deletion already happened, so a failure is logged and never reported as a
 * failed deletion. Image files keep the orphan sweep's own age gate; a just-written avatar waits
 * for the next pass, everything else is removed now.
 */
export async function cleanupDeletedAccountFiles(avatarUrls: ReadonlyArray<string | null>): Promise<void> {
	try {
		const avatarImageIds = avatarUrls.map((avatarUrl) => imageIdFromLocalUrl(avatarUrl)).filter((imageId) => imageId !== undefined);
		for (const imageId of avatarImageIds) {
			// The guard keeps an image another owner still displays.
			await imageRepository.deleteImageIfUnreferenced(imageId);
		}
		if (avatarImageIds.length > 0) await imageMaintenanceService.purgeOrphanedImages();

		// The same active list the refresh worker prunes with; the deleted profiles are not on it.
		await Promise.all([
			downloadsService.sweepOrphanArtifacts(),
			findProfilesWithDiscoverActivity().then((profiles) => discoverSnapshotStore.prune(profiles)),
		]);
	} catch (error) {
		logger.warn("Cleanup of a deleted account's files failed", { error: errorMessage(error) });
	}
}
