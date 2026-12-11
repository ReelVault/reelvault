import type { Database } from "bun:sqlite";
import { basename, dirname, relative } from "node:path";
import type { OfflineRebuildIssue } from "@/modules/metadata-sidecars/offline-rebuild.types";
import { SERIES_DOCUMENT_NAMES } from "@/modules/metadata-sidecars/saver/sidecar-path.policy";
import { isIgnoredFixedPath } from "@/modules/scanner/disk/file.scanner";
import { isVideoFile } from "@/utils/filesystem/path.utils";
import { coveredEpisodeNumbers, parseEpisode } from "./catalog-episode.parser";
import { CatalogImporter, type CollectImportDocumentsOptions, insertMetadataRow } from "./catalog-importer.operation";
import { type CatalogDirectoryNode, findDocumentsByNames, findMatchingFiles } from "./catalog-tree.walker";

/** Two files that name the same season and episode: the first one is imported, the rest are recorded. */
const DUPLICATE_EPISODE_REASON = "season and episode number already imported; file skipped";

export class CatalogSeriesImporter extends CatalogImporter {
	protected buildImportOptions(
		database: Database,
		libraryId: string,
		root: string,
		tree: ReadonlyMap<string, CatalogDirectoryNode>,
		skipped: OfflineRebuildIssue[],
	): CollectImportDocumentsOptions {
		const documents = findDocumentsByNames(tree, root, SERIES_DOCUMENT_NAMES);
		const claimedVideoPaths = new Set<string>();
		const isClaimableVideo = (path: string): boolean => isVideoFile(path) && !isIgnoredFixedPath(relative(root, path));

		return {
			documents,
			mediaKind: "series",
			skipReason: "unsupported or invalid series sidecar",
			skipped,
			importDocument: (documentPath, document, now) => {
				const metadataId = crypto.randomUUID();
				const seriesDirectory = dirname(documentPath);
				insertMetadataRow(database, { id: metadataId, type: "tv_show", document, now });
				// Each series gets fresh ids, so no episode can predate this import.
				// Remembering the keys we inserted replaces a SELECT per episode.
				const importedEpisodes = new Set<string>();
				let mediaFiles = 0;
				for (const videoPath of findMatchingFiles(tree, seriesDirectory, isClaimableVideo)) {
					if (claimedVideoPaths.has(videoPath)) continue;

					claimedVideoPaths.add(videoPath);
					const episode = parseEpisode(basename(videoPath));
					if (!episode) continue;

					const seasonId = `${metadataId}-${episode.season}`;
					database.run(
						"INSERT OR IGNORE INTO seasons (id, stable_key, metadata_id, season_number, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
						[seasonId, seasonId, metadataId, episode.season, now, now],
					);
					// A range file covers several episodes with one media file, as it
					// does online; each covered episode gets its own row.
					for (const episodeNumber of coveredEpisodeNumbers(episode)) {
						const episodeKey = `${seasonId}:${episodeNumber}`;
						if (importedEpisodes.has(episodeKey)) {
							skipped.push({ path: videoPath, reason: DUPLICATE_EPISODE_REASON });
							continue;
						}
						importedEpisodes.add(episodeKey);
						const episodeId = crypto.randomUUID();
						database.run(
							"INSERT INTO episodes (id, stable_key, season_id, type, episode_number, title, created_at, updated_at) VALUES (?, ?, ?, 'regular', ?, ?, ?, ?)",
							[episodeId, episodeId, seasonId, episodeNumber, basename(videoPath), now, now],
						);
						database.run(
							"INSERT INTO media_files (id, library_id, metadata_id, episode_id, file_path, file_name, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)",
							[crypto.randomUUID(), libraryId, metadataId, episodeId, videoPath, basename(videoPath), now, now],
						);
						mediaFiles++;
					}
				}

				return mediaFiles;
			},
		};
	}
}
