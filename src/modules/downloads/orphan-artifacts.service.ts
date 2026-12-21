import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { downloadsRepository } from "@/repositories/downloads/downloads.repository";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { errorMessage, isMissingFile } from "@/utils/errors/domain.errors";
import { type DirectoryEntry, readDirectoryEntries, removeTree } from "@/utils/filesystem/directory.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { pruneEmptyDownloadAncestors } from "./download-files.utils";
import {
	computeDownloadPathKey,
	type DownloadByPathDirectory,
	listDownloadByPathDirectories,
	readDownloadManifest,
} from "./download-storage.utils";

const logger = createLogger("DownloadsOrphans");

/** A UUID directory named after a download; anything else under the root is left alone. */
const DOWNLOAD_ID_DIRECTORY_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORPHAN_SWEEP_BATCH_SIZE = 500;

/** The dry-run view of the artifact sweep: manifest-bearing directories are adoptable, never orphans. */
export interface OrphanArtifactsReport {
	readonly adoptable: string[];
	readonly orphans: string[];
}

async function orphanIdsWithoutRows(ids: readonly string[]): Promise<string[]> {
	const result: string[] = [];
	for (let offset = 0; offset < ids.length; offset += ORPHAN_SWEEP_BATCH_SIZE) {
		const batch = ids.slice(offset, offset + ORPHAN_SWEEP_BATCH_SIZE);
		const known = await downloadsRepository.findExistingIds(batch);
		for (const id of batch) {
			if (!known.has(id)) result.push(id);
		}
	}

	return result;
}

/**
 * The `pathKey/quality` identities an active or completed row serves. A
 * by-path directory is kept while its identity is in this set, however its
 * files got there.
 */
async function referencedByPathKeys(): Promise<Set<string>> {
	const referenced = await downloadsRepository.findActiveOrCompletedSourcePaths();

	return new Set(referenced.map(({ filePath, quality }) => `${computeDownloadPathKey(filePath, quality)}/${quality}`));
}

/**
 * Reports manifest-bearing directories as adoptable and directories no
 * download row references as orphans, for both layouts: legacy id-named
 * directories and the by-path tree. A by-path directory without a parseable
 * manifest — a crashed or failed run's partial, whose manifest is written
 * only on success — is matched by its directory naming instead; a directory
 * whose naming is malformed is never listed, so it is never deleted.
 * Reads nothing but the disk and the download rows, so the boot sweep can
 * show its work before deleting anything.
 */
export async function reportOrphanArtifacts(): Promise<OrphanArtifactsReport> {
	const root = serverConfig.paths.downloads;
	let entries: DirectoryEntry[];
	try {
		entries = await readDirectoryEntries(root);
	} catch (error) {
		if (isMissingFile(error)) return { adoptable: [], orphans: [] };

		throw error;
	}

	const ioConcurrency = systemResourcesService.getIoConcurrency();
	const legacy = entries
		.filter((entry) => entry.isDirectory && DOWNLOAD_ID_DIRECTORY_REGEX.test(entry.name))
		.map((entry) => ({ id: entry.name, directory: join(root, entry.name) }));
	const legacyManifests = await mapConcurrent(legacy, ioConcurrency, (entry) => readDownloadManifest(entry.directory));

	const adoptable: string[] = [];
	const candidateIds: string[] = [];
	for (const [index, entry] of legacy.entries()) {
		if (legacyManifests[index]) adoptable.push(entry.directory);
		else candidateIds.push(entry.id);
	}

	const [orphanIds, byPathEntries] = await Promise.all([orphanIdsWithoutRows(candidateIds), listDownloadByPathDirectories()]);
	const orphans = orphanIds.map((id) => join(root, id));
	const byPathManifests = await mapConcurrent(byPathEntries, ioConcurrency, (entry) => readDownloadManifest(entry.directory));

	const candidates: DownloadByPathDirectory[] = [];
	for (const [index, entry] of byPathEntries.entries()) {
		if (byPathManifests[index]) adoptable.push(entry.directory);
		else candidates.push(entry);
	}

	if (candidates.length > 0) {
		const referenced = await referencedByPathKeys();
		for (const candidate of candidates) {
			if (!referenced.has(`${candidate.pathKey}/${candidate.quality}`)) orphans.push(candidate.directory);
		}
	}

	return { adoptable, orphans };
}

/**
 * Removes orphan artifact trees one at a time and prunes the empty parent
 * directories each removal leaves behind. One unremovable tree warns and
 * does not stop the sweep; the caller reports the bounded count removed.
 */
export async function removeOrphanArtifacts(orphans: readonly string[]): Promise<number> {
	let removed = 0;
	for (const path of orphans) {
		try {
			// awaits: sequential — the empty parents are pruned only once the tree itself is gone
			await removeTree(path);
			await pruneEmptyDownloadAncestors(path);
			removed++;
		} catch (error) {
			logger.warn("Could not remove the artifacts of a deleted download", { path, error: errorMessage(error) });
		}
	}

	return removed;
}
