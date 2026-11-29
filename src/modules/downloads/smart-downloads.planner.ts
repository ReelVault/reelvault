/** One playable episode of a series, in the state the profile sees it. */
export interface SmartDownloadEpisode {
	episodeId: string;
	mediaFileId: string;
	seasonNumber: number;
	episodeNumber: number;
	/** Source size in bytes; 0 when unknown. */
	sizeBytes: number;
	watched: boolean;
	downloaded: boolean;
}

export type SmartDownloadQueueItem = Pick<SmartDownloadEpisode, "episodeId" | "mediaFileId" | "seasonNumber" | "episodeNumber">;

export interface SmartDownloadPlan {
	metadataId: string;
	/** Playable (non-special, numbered, with a media file) episodes of the series. */
	total: number;
	/** Episodes the profile already has a download for. */
	downloaded: number;
	remaining: number;
	/** `downloaded/total`, e.g. `3/13`. */
	progress: string;
	/** Next episodes in FIFO order, starting at the first unwatched one. */
	queue: SmartDownloadQueueItem[];
}

/** Strict season → episode order: the literal first unwatched episode is the queue head. */
function compareEpisodes(left: SmartDownloadEpisode, right: SmartDownloadEpisode): number {
	return left.seasonNumber - right.seasonNumber || left.episodeNumber - right.episodeNumber;
}

/**
 * Builds the smart-download queue without touching storage. Watched and already
 * downloaded episodes are skipped; the window stops at `limit` episodes or at
 * the first episode that would exceed `freeBytes` (0 means no size limit).
 */
export function planSmartDownloads(input: {
	metadataId: string;
	episodes: readonly SmartDownloadEpisode[];
	limit: number;
	freeBytes: number;
}): SmartDownloadPlan {
	const ordered = [...input.episodes].toSorted(compareEpisodes);
	const downloaded = ordered.filter((episode) => episode.downloaded).length;
	const queue: SmartDownloadQueueItem[] = [];
	let queuedBytes = 0;

	for (const episode of ordered) {
		if (episode.watched || episode.downloaded) continue;
		if (queue.length >= input.limit) break;
		if (input.freeBytes > 0 && queuedBytes + episode.sizeBytes > input.freeBytes) break;

		queue.push({
			episodeId: episode.episodeId,
			mediaFileId: episode.mediaFileId,
			seasonNumber: episode.seasonNumber,
			episodeNumber: episode.episodeNumber,
		});
		queuedBytes += episode.sizeBytes;
	}

	const total = ordered.length;

	return {
		metadataId: input.metadataId,
		total,
		downloaded,
		remaining: total - downloaded,
		progress: `${downloaded}/${total}`,
		queue,
	};
}
