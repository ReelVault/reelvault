import { rm } from "node:fs/promises";
import { join } from "node:path";
import { file } from "bun";
import { serverConfig } from "@/config/server/server.config";
import type { DownloadQuality } from "@/integrations/drizzle-orm/constants/downloads.constants";
import { type DownloadRow, downloadsRepository } from "@/repositories/downloads.repository";
import { mediaRepository } from "@/repositories/media-files.repository";
import { isRegularFile } from "@/utils/file.utils";
import { downloadDirectoryForPath } from "./download-storage.utils";

const FILE_EXTENSION_REGEX = /\.[^.]+$/;
const ILLEGAL_FILENAME_CHARS_REGEX = /["\\/:*?<>|]+/g;

/** The legacy folder a download writes into: one per download, named after its id. */
export function downloadDirectory(downloadId: string): string {
	return join(serverConfig.paths.downloads, downloadId);
}

/** The file name of a download's MP4: the source name without its extension or illegal characters, plus the quality. */
export function downloadFileName(sourceFileName: string, quality: string): string {
	const baseName =
		sourceFileName.replace(FILE_EXTENSION_REGEX, "").replaceAll(ILLEGAL_FILENAME_CHARS_REGEX, "_").slice(0, 120) || "download";

	return `${baseName}.${quality === "original" ? "mp4" : `${quality}.mp4`}`;
}

/** The MP4 of a download inside its directory. */
export function downloadFilePath(downloadId: string, fileName: string): string {
	return join(downloadDirectory(downloadId), fileName);
}

/**
 * Where a finished artifact lives. Legacy rows keep their id-named folder;
 * new ones are found from the source path and quality recorded in the row.
 */
export async function findDownloadFilePath(
	row: Pick<DownloadRow, "id" | "mediaFileId" | "quality" | "fileName">,
): Promise<string | undefined> {
	if (!row.fileName) return undefined;

	const legacy = downloadFilePath(row.id, row.fileName);
	if (await file(legacy).exists()) return legacy;

	const source = (await mediaRepository.findPathsByIds([row.mediaFileId])).get(row.mediaFileId);
	if (!source?.filePath) return undefined;

	const byPath = join(downloadDirectoryForPath(source.filePath, row.quality), row.fileName);
	if (await file(byPath).exists()) return byPath;

	return undefined;
}

/** Completed download as a file handle — never exposes the storage path. */
export async function resolveDownloadFile(row: DownloadRow | null | undefined): Promise<{ fileName: string; blob: Blob } | null> {
	if (row?.status !== "completed" || !row.fileName) return null;

	const path = await findDownloadFilePath(row);
	if (!path) return null;

	return { fileName: row.fileName, blob: file(path) };
}

/** A completed row this profile can reuse instead of transcoding the same source and quality again. */
export async function insertSharedCompletedDownload(params: {
	profileId: string;
	mediaFileId: string;
	sourceFilePath: string;
	quality: DownloadQuality;
}): Promise<DownloadRow | null> {
	const completed = await downloadsRepository.findCompletedByMediaAndQuality(params.mediaFileId, params.quality);
	if (!completed?.fileName) return null;

	const artifactPath = join(downloadDirectoryForPath(params.sourceFilePath, params.quality), completed.fileName);
	if (!(await isRegularFile(artifactPath))) return null;

	return await downloadsRepository.insert({
		profileId: params.profileId,
		mediaFileId: params.mediaFileId,
		quality: params.quality,
		status: "completed",
		progressPercent: 100,
		sizeBytes: completed.sizeBytes,
		fileName: completed.fileName,
	});
}

export async function deleteDownloadFile(row: DownloadRow): Promise<void> {
	const path = await findDownloadFilePath(row);
	if (!path) return;

	// A legacy id-named folder belongs to this row alone. A path-keyed artifact is
	// shared by every completed row for the same file and quality, so the last
	// reference removes it, not the first one to be deleted or cancelled.
	const legacyPath = downloadFilePath(row.id, row.fileName ?? "");
	if (path !== legacyPath && (await downloadsRepository.hasOtherCompletedByMediaAndQuality(row.mediaFileId, row.quality, row.id))) {
		return;
	}

	await deleteDownloadOutput(path);
}

/** A run's own cleanup must leave an artifact another completed row still serves. */
export async function deleteDownloadOutputIfUnreferenced(params: {
	downloadId: string;
	mediaFileId: string;
	quality: DownloadQuality;
	outputPath: string;
}): Promise<void> {
	if (await downloadsRepository.hasOtherCompletedByMediaAndQuality(params.mediaFileId, params.quality, params.downloadId)) return;

	await deleteDownloadOutput(params.outputPath);
}

/**
 * Deletes a download output under `serverConfig.paths.downloads`. `deleteFile`
 * refuses every video extension (library protection), which would orphan every
 * .mp4 here — downloads own this directory, so the removal bypasses that guard on purpose.
 */
export async function deleteDownloadOutput(path: string): Promise<void> {
	await rm(path, { force: true });
}
