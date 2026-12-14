import type { BulkItemResult, BulkResult } from "@reelvault/sdk/common";
import { serverConfig } from "@/config/server/server.config";
import { downloadsRepository } from "@/repositories/downloads/downloads.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { findSmartPlayData } from "@/repositories/playback/smart-play.reader";
import { isProgressCompleted, latestProgressByEpisode } from "@/services/playback/progress/progress.utils";
import { selectPreferredMediaFile } from "@/services/playback/smart-play/smart-play.resolver";
import { loadDownloadsEnabledForPath } from "@/services/policies/library-policy.service";
import { resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { allowedMetadataIdsForProfile } from "@/services/users/ratings/profile-rating.service";
import { toMap } from "@/utils/array/array.utils";
import { assertFound, bulkErrorCodeOf, DomainError } from "@/utils/errors/domain.errors";
import { clamp } from "@/utils/math/math.utils";
import { isNullish } from "@/utils/types/type.utils";
import { planSmartDownloads, type SmartDownloadEpisode, type SmartDownloadPlan } from "./smart-downloads.planner";

const SMART_DOWNLOAD_WINDOW_DEFAULT = 3;
const SMART_DOWNLOAD_WINDOW_MAX = 20;

export interface SmartDownloadBody {
	metadataId: string;
	quality?: string | undefined;
	/** Bounded window size; the route caps it before the service sees it. */
	limit?: number | undefined;
}

type SmartPlayData = NonNullable<Awaited<ReturnType<typeof findSmartPlayData>>>;
type SmartFile = SmartPlayData["mediaFiles"][number];

/** Preferred file and watch/download state of every playable episode of the series. */
async function collectEpisodes(profileId: string, data: SmartPlayData): Promise<SmartDownloadEpisode[]> {
	const seasonNumberById = toMap(
		data.seasons,
		(season) => season.id,
		(season) => season.seasonNumber,
	);
	const filesByEpisode = new Map<string, SmartFile[]>();
	for (const file of data.mediaFiles) {
		if (!file.episodeId) continue;

		const files = filesByEpisode.get(file.episodeId) ?? [];
		files.push(file);
		filesByEpisode.set(file.episodeId, files);
	}
	const candidateIds = data.mediaFiles.filter((file) => file.episodeId).map((file) => file.id);
	const progressByEpisode = latestProgressByEpisode(data.progress, (row, episodeId) =>
		(filesByEpisode.get(episodeId) ?? []).some((file) => file.id === row.mediaFileId),
	);
	const [downloadedIds, sizes] = await Promise.all([
		downloadsRepository.findExistingByProfileAndMedia(profileId, candidateIds),
		mediaRepository.findSizesByIds(candidateIds),
	]);

	const episodes: SmartDownloadEpisode[] = [];
	for (const episode of data.episodes) {
		const seasonNumber = seasonNumberById.get(episode.seasonId);
		if (isNullish(seasonNumber) || isNullish(episode.episodeNumber)) continue;

		const file = selectPreferredMediaFile(filesByEpisode.get(episode.id) ?? []);
		if (!file) continue;

		const progress = progressByEpisode.get(episode.id);
		episodes.push({
			episodeId: episode.id,
			mediaFileId: file.id,
			seasonNumber,
			episodeNumber: episode.episodeNumber,
			sizeBytes: sizes.get(file.id) ?? 0,
			watched: progress ? isProgressCompleted(progress) : false,
			downloaded: downloadedIds.has(file.id),
		});
	}

	return episodes;
}

/** Builds a series' plan from the first unwatched episode; no row is written. */
export async function planSmartDownloadsForProfile(profileId: string, body: SmartDownloadBody): Promise<SmartDownloadPlan> {
	// Blocked profiles and titles above the ceiling are refused before any episode is read, in the stream-access guard's order.
	const policy = await resolveProfilePolicy(profileId);
	if (policy.blockPlayback)
		throw new DomainError("forbidden", "Playback is not available for this profile", { code: "profile.playback_blocked" });
	if (policy.blockDownloads)
		throw new DomainError("forbidden", "Downloads are not available for this profile", { code: "profile.downloads_blocked" });

	if (!(await allowedMetadataIdsForProfile(profileId, [body.metadataId], policy)).has(body.metadataId))
		assertFound(undefined, "Metadata", body.metadataId);

	const data = await findSmartPlayData(body.metadataId, profileId);
	assertFound(data, "Metadata", body.metadataId);
	if (data.metadata.type !== "tv_show") {
		throw new DomainError("validation", "Smart downloads are only available for series", {
			code: "downloads.smart.not_series",
		});
	}

	const episodes = await collectEpisodes(profileId, data);
	const limit = clamp(body.limit ?? SMART_DOWNLOAD_WINDOW_DEFAULT, 1, SMART_DOWNLOAD_WINDOW_MAX);
	const maxBytes = serverConfig.downloads.maxStorageBytesPerProfile;
	const usedBytes = await downloadsRepository.storageUsedByProfile(profileId);
	const freeBytes = maxBytes > 0 ? Math.max(0, maxBytes - usedBytes) : 0;

	return planSmartDownloads({ metadataId: body.metadataId, episodes, limit, freeBytes });
}

/**
 * Enqueues the planned window through the caller's prepare path. Building the
 * plan again skips files with a download row, so repeated calls extend the FIFO
 * window but never create a second download of the same episode.
 */
export async function queueSmartDownloadsForProfile(
	profileId: string,
	body: SmartDownloadBody,
	assertAccess: (mediaFileId: string) => Promise<void>,
	prepare: (mediaFileId: string, downloadsEnabledForPath?: (filePath: string) => boolean) => Promise<unknown>,
): Promise<BulkResult & { plan: SmartDownloadPlan }> {
	const plan = await planSmartDownloadsForProfile(profileId, body);
	// One library-policy load for the planned window; each prepare checks its path at its own turn.
	const downloadsEnabledForPath = await loadDownloadsEnabledForPath(plan.queue.length > 0);
	const results: BulkItemResult[] = [];
	for (const item of plan.queue) {
		try {
			// awaits: sequential — access is checked before the download is prepared
			await assertAccess(item.mediaFileId);
			await prepare(item.mediaFileId, downloadsEnabledForPath);
			results.push({ id: item.episodeId, status: "ok" });
		} catch (error) {
			results.push({ id: item.episodeId, status: "error", code: bulkErrorCodeOf(error, "downloads.queue_failed") });
		}
	}

	const failed = results.filter((result) => result.status === "error").length;

	return { dryRun: false, summary: { ok: results.length - failed, failed, skipped: 0 }, results, plan };
}
