import { join } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { downloadsRepository } from "@/repositories/downloads.repository";
import { type DirectoryEntry, readDirectoryEntries } from "@/utils/directory.utils";
import { isMissingFile } from "@/utils/domain.errors";
import { listDownloadManifestDirectories, readDownloadManifest } from "./download-storage.utils";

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
 * Reports manifest-bearing directories as adoptable and legacy id-named
 * directories without a row as orphans. Reads nothing but the disk and the
 * download ids, so the boot sweep can show its work before deleting anything.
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

	const adoptable: string[] = [];
	const candidateIds: string[] = [];
	for (const entry of entries) {
		if (!(entry.isDirectory && DOWNLOAD_ID_DIRECTORY_REGEX.test(entry.name))) continue;

		const path = join(root, entry.name);
		if (await readDownloadManifest(path)) adoptable.push(path);
		else candidateIds.push(entry.name);
	}

	const orphanIds = await orphanIdsWithoutRows(candidateIds);
	for (const path of await listDownloadManifestDirectories()) {
		if (await readDownloadManifest(path)) adoptable.push(path);
	}

	return { adoptable, orphans: orphanIds.map((id) => join(root, id)) };
}
