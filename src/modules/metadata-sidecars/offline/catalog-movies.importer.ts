import type { Database } from "bun:sqlite";
import { basename, dirname, relative } from "node:path";
import type { OfflineRebuildIssue } from "@/modules/metadata-sidecars/offline-rebuild.types";
import { MOVIE_DOCUMENT_NAMES } from "@/modules/metadata-sidecars/saver/sidecar-path.policy";
import { isIgnoredFixedPath } from "@/modules/scanner/disk/file.scanner";
import { isVideoFile } from "@/utils/filesystem/path.utils";
import { CatalogImporter, type CollectImportDocumentsOptions, insertMetadataRow } from "./catalog-importer.operation";
import { type CatalogDirectoryNode, findDocumentsByNames, findMatchingFiles } from "./catalog-tree.walker";

export class CatalogMoviesImporter extends CatalogImporter {
	protected buildImportOptions(
		database: Database,
		libraryId: string,
		root: string,
		tree: ReadonlyMap<string, CatalogDirectoryNode>,
		skipped: OfflineRebuildIssue[],
	): CollectImportDocumentsOptions {
		const documents = findDocumentsByNames(tree, root, MOVIE_DOCUMENT_NAMES);
		const claimedVideoPaths = new Set<string>();
		const isClaimableVideo = (path: string): boolean => isVideoFile(path) && !isIgnoredFixedPath(relative(root, path));

		return {
			documents,
			mediaKind: "movie",
			skipReason: "unsupported or invalid movie sidecar",
			skipped,
			importDocument: (documentPath, document, now) => {
				const metadataId = crypto.randomUUID();
				const movieId = crypto.randomUUID();
				const directory = dirname(documentPath);
				insertMetadataRow(database, { id: metadataId, type: "movie", document, now });
				database.run("INSERT INTO movies (id, stable_key, metadata_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)", [
					movieId,
					movieId,
					metadataId,
					now,
					now,
				]);
				let fileIndex = 0;
				// Only videos sitting NEXT TO the movie.nfo belong to this movie — a
				// recursive scan would let one root-level sidecar claim every video in
				// the subtree (episode folders included).
				for (const videoPath of findMatchingFiles(tree, directory, isClaimableVideo, { recursive: false })) {
					if (claimedVideoPaths.has(videoPath)) continue;

					claimedVideoPaths.add(videoPath);
					const id = crypto.randomUUID();
					database.run(
						"INSERT INTO media_files (id, library_id, metadata_id, movie_id, file_path, file_name, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
						[id, libraryId, metadataId, movieId, videoPath, basename(videoPath), fileIndex === 0 ? 1 : 0, now, now],
					);
					fileIndex++;
				}

				return fileIndex;
			},
		};
	}
}
