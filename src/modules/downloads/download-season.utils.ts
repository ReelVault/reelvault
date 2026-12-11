import { episodesRepository } from "@/repositories/catalog/episodes.repository";

/** One episode's candidate media file for a season download. */
export interface SeasonFileCandidate {
	mediaFileId: string;
	isDefault: boolean;
	sizeBytes: number;
}

/** The default file of an episode wins; otherwise the first file seen is kept. */
export function preferDefaultFile(current: SeasonFileCandidate | null, candidate: SeasonFileCandidate | null): SeasonFileCandidate | null {
	if (!current) return candidate;
	if (candidate?.isDefault && !current.isDefault) return candidate;

	return current;
}

/** The preferred media file per episode of the season, plus their total size for the season quota check. */
export async function collectSeasonFiles(season: {
	id: string;
	metadataId: string;
}): Promise<{ episodeFiles: Map<string, SeasonFileCandidate | null>; estimatedBytes: number }> {
	const episodeFiles = new Map<string, SeasonFileCandidate | null>();
	for (const row of await episodesRepository.findEpisodesWithFilesByMetadataId(season.metadataId)) {
		if (row.seasonId !== season.id) continue;
		const candidate = row.mediaFileId
			? { mediaFileId: row.mediaFileId, isDefault: row.mediaFileIsDefault === true, sizeBytes: row.mediaFileSize ?? 0 }
			: null;
		episodeFiles.set(row.id, preferDefaultFile(episodeFiles.get(row.id) ?? null, candidate));
	}

	let estimatedBytes = 0;
	for (const chosen of episodeFiles.values()) estimatedBytes += chosen?.sizeBytes ?? 0;

	return { episodeFiles, estimatedBytes };
}
