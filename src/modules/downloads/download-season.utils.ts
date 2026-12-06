import { episodesRepository } from "@/repositories/episodes.repository";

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

/** The preferred media file per episode of the season. */
export async function collectSeasonFiles(season: { id: string; metadataId: string }): Promise<Map<string, SeasonFileCandidate | null>> {
	const episodeFiles = new Map<string, SeasonFileCandidate | null>();
	for (const row of await episodesRepository.findEpisodesWithFilesByMetadataId(season.metadataId)) {
		if (row.seasonId !== season.id) continue;
		const candidate = row.mediaFileId
			? { mediaFileId: row.mediaFileId, isDefault: row.mediaFileIsDefault === true, sizeBytes: row.mediaFileSize ?? 0 }
			: null;
		episodeFiles.set(row.id, preferDefaultFile(episodeFiles.get(row.id) ?? null, candidate));
	}

	return episodeFiles;
}
