import type { CreateWatchedHistory } from "@reelvault/sdk/common";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { watchedHistoryRepository } from "@/repositories/users/watched-history/watched-history.repository";
import { playbackProgressService } from "@/services/playback/progress/playback-progress.service";
import { invalidateProfileCaches } from "@/services/users/profiles/cache-invalidation.cache";
import { assertTitleAllowedForProfile } from "@/services/users/ratings/content-rating.service";
import { assertFound, assertProfileId } from "@/utils/errors/domain.errors";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { watchedHistoryLog } from "./watched-history.logger";

export async function sync(body: CreateWatchedHistory, profileId?: string): Promise<{ success: true }> {
	return await runSafely(watchedHistoryLog, "sync", async () => {
		assertProfileId(profileId);

		// A stale catalog id would otherwise surface as an FK violation (500).
		const mediaFile = await mediaRepository.findIdentityWithLibrary(body.mediaFileId);
		assertFound(mediaFile, "MediaFile", body.mediaFileId);
		// History is a read-filtered list, so its writes answer the same 404 for a
		// title the profile's ceiling hides instead of recording it behind the filter.
		await assertTitleAllowedForProfile(profileId, mediaFile.metadataId);

		// A finished file takes the playback path: progress and history are written in one
		// transaction (a second mark adds no history row), the title leaves the watchlist when
		// the profile asked for that, and the profile caches are dropped.
		if (body.isFullWatch === true) {
			await playbackProgressService.setWatchStateBulk({ mediaFileIds: [body.mediaFileId], watched: true }, profileId);

			return { success: true };
		}

		await watchedHistoryRepository.recordPlay({ ...body, profileId });
		invalidateProfileCaches(profileId);

		return { success: true };
	});
}
