import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { moviesRepository } from "@/repositories/catalog/movies.repository";
import { DomainError } from "@/utils/errors/domain.errors";

import type { MetadataMatch } from "./media-file.processor";

/**
 * Local videos are titles in their own right: the metadata row is keyed by
 * the cleaned file/folder name, has no provider links and no poster, so a
 * refresh never calls a provider and the catalog shows its placeholder.
 */
export async function ensureLocalVideoMetadata(title: string): Promise<MetadataMatch> {
	const values = { title, type: "movie" as const, releaseDate: "" };
	const metadata = await metadataRepository.findOrCreateByIdentity({ ...values, values });
	if (!metadata)
		throw new DomainError("internal", `Failed to create local video metadata: ${title}`, {
			code: "local_video.metadata_failed",
		});

	const movie = await moviesRepository.findOrCreateByMetadataId({
		metadataId: metadata.id,
		metadataStableKey: metadata.stableKey,
	});
	if (!movie)
		throw new DomainError("internal", `Failed to create the local video entry: ${title}`, {
			code: "local_video.movie_failed",
		});

	return { metadataId: metadata.id, movieId: movie.id, episodeId: null };
}
