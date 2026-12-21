import { Database } from "bun:sqlite";
import { copyFile, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";

import { file } from "bun";

import { serverConfig } from "@/config/server/server.config";
import { CORE_ARTIFACTS_OWNER } from "@/integrations/drizzle-orm/constants/media-artifacts.constants";
import { parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { TRICKPLAY_ARTIFACT_KIND } from "@/modules/trickplay/trickplay-artifacts.utils";
import {
	computeTrickplayPathKey,
	createTrickplayStorageKey,
	isSidecarStorageKey,
	resolveArtifactPath,
	resolveTrickplayDirectory,
	toTrickplayManifestContentType,
	type TrickplayManifestArtifact,
} from "@/modules/trickplay/trickplay-storage.utils";
import { mediaArtifactsRepository } from "@/repositories/artifacts/media-artifacts.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { mediaArtifactsService } from "@/services/artifacts/media-artifacts.service";
import { writeTrickplayManifest } from "@/services/trickplay/trickplay-adoption.service";
import { findOrphanTrickplayDirectories, type StorageMode } from "@/services/trickplay/trickplay-storage-migration.service";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { deleteFile, fileExists, getFileStats, writeFileAtomic } from "@/utils/filesystem/file.utils";
import { isSubpath, normalizePath } from "@/utils/filesystem/path.utils";
import { suppressWatcherPath } from "@/utils/filesystem/watcher-write-suppression.utils";

interface LegacyBackupArtifact {
	readonly id: string;
	readonly contentType: string;
	readonly storageKey: string;
}

interface LegacyBackupMediaFile {
	readonly filePath: string;
	readonly size: number | null;
	readonly mtimeMs: number | null;
}

interface LegacyBackupReader {
	readonly readMediaFile: (mediaFileId: string) => LegacyBackupMediaFile | null;
	readonly readArtifacts: (mediaFileId: string) => LegacyBackupArtifact[];
	readonly close: () => void;
}

interface LegacyArtifactDirectory {
	readonly path: string;
	readonly bytes: number;
}

const BACKUP_MEDIA_FILES = "media_files";
const BACKUP_MEDIA_ARTIFACTS = "media_artifacts";

function backupColumns(backup: Database, table: typeof BACKUP_MEDIA_FILES | typeof BACKUP_MEDIA_ARTIFACTS): Set<string> {
	const rows = backup.query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)").all(table);

	return new Set(rows.map((row) => row.name));
}

function assertBackupColumn(columns: ReadonlySet<string>, table: string, column: string): void {
	if (columns.has(column)) return;

	throw new DomainError("validation", `Backup table '${table}' has no '${column}' column`, { code: "trickplay.recovery_backup_invalid" });
}

/** The first spelling of a column this backup has; older schemas renamed a few. */
function backupColumn(columns: ReadonlySet<string>, candidates: readonly string[]): string | undefined {
	return candidates.find((column) => columns.has(column));
}

/**
 * Opens the previous database read-only and prepares the two reads recovery
 * needs: one media file by id and its core trickplay artifacts. Only the id in
 * each orphan directory is queried, never the whole backup. The mtime column
 * moved from `mtime_ms` to `source_mtime_ms`; either spelling is accepted.
 */
function openLegacyBackup(backupPath: string): LegacyBackupReader {
	const backup = new Database(backupPath, { readonly: true, create: false });
	try {
		const mediaColumns = backupColumns(backup, BACKUP_MEDIA_FILES);
		assertBackupColumn(mediaColumns, BACKUP_MEDIA_FILES, "id");
		assertBackupColumn(mediaColumns, BACKUP_MEDIA_FILES, "file_path");
		const artifactColumns = backupColumns(backup, BACKUP_MEDIA_ARTIFACTS);
		for (const column of ["id", "media_file_id", "plugin_id", "kind", "content_type", "storage_key"]) {
			assertBackupColumn(artifactColumns, BACKUP_MEDIA_ARTIFACTS, column);
		}

		const mtimeColumn = backupColumn(mediaColumns, ["source_mtime_ms", "mtime_ms"]);
		const sizeColumn = backupColumn(mediaColumns, ["file_size", "size"]);
		const mediaStatement = backup.query<{ id: string; file_path: string; file_size: number | null; mtime_ms: number | null }, [string]>(
			`SELECT id, file_path, ${sizeColumn ?? "NULL"} AS file_size, ${mtimeColumn ?? "NULL"} AS mtime_ms FROM ${BACKUP_MEDIA_FILES} WHERE id = ?`,
		);
		const artifactStatement = backup.query<{ id: string; content_type: string; storage_key: string }, [string, string, string]>(
			`SELECT id, content_type, storage_key FROM ${BACKUP_MEDIA_ARTIFACTS} WHERE media_file_id = ? AND plugin_id = ? AND kind = ?`,
		);

		return {
			readMediaFile: (mediaFileId) => {
				const [row] = mediaStatement.all(mediaFileId);
				if (!row) return null;

				return { filePath: row.file_path, size: row.file_size, mtimeMs: row.mtime_ms };
			},
			readArtifacts: (mediaFileId) =>
				artifactStatement.all(mediaFileId, CORE_ARTIFACTS_OWNER, TRICKPLAY_ARTIFACT_KIND).map((row) => ({
					id: row.id,
					contentType: row.content_type,
					storageKey: row.storage_key,
				})),
			close: () => backup.close(),
		};
	} catch (error) {
		backup.close();
		throw error;
	}
}

/** The top-level directories named by a media file id — the pre-path-keyed layout. */
async function legacyArtifactDirectories(): Promise<LegacyArtifactDirectory[]> {
	const artifactsRoot = resolve(serverConfig.paths.artifacts);
	const orphans = await findOrphanTrickplayDirectories();

	return orphans.filter((orphan) => dirname(resolve(orphan.path)) === artifactsRoot);
}

/** Legacy keys are `<media file id>/<artifact id>`; a backup may already hold the absolute path. */
function legacyArtifactPath(storageKey: string): string | undefined {
	const artifactsRoot = resolve(serverConfig.paths.artifacts);
	const candidate = isAbsolute(storageKey) ? resolve(storageKey) : resolve(artifactsRoot, storageKey);

	return isSubpath(candidate, artifactsRoot) ? candidate : undefined;
}

function rewriteCueUrls(vtt: string, oldMediaFileId: string, mediaFileId: string): string {
	return vtt.replaceAll(`/v1/media-files/${oldMediaFileId}/artifacts/`, `/v1/media-files/${mediaFileId}/artifacts/`);
}

interface PreparedLegacyArtifact {
	readonly id: string;
	readonly contentType: TrickplayManifestArtifact["contentType"];
	readonly storageKey: string;
	readonly from: string;
	readonly destination: string;
	readonly size: number;
}

/** Every artifact is validated before anything is written: one bad blob fails the generation, never half of it. */
async function prepareLegacyArtifacts(
	artifacts: readonly LegacyBackupArtifact[],
	directory: string,
	current: { id: string; filePath: string },
	to: StorageMode,
	pathKey: string,
): Promise<PreparedLegacyArtifact[]> {
	const prepared: PreparedLegacyArtifact[] = [];
	for (const artifact of artifacts) {
		const contentType = toTrickplayManifestContentType(artifact.contentType);
		const from = legacyArtifactPath(artifact.storageKey);
		if (!(from && isSubpath(from, directory))) {
			throw new DomainError("validation", "Legacy artifact escapes its generation directory", {
				code: "trickplay.recovery_artifact_outside_directory",
			});
		}
		const stats = await getFileStats(from);
		if (!stats?.isFile() || stats.size === 0) {
			throw new DomainError("not_found", "Legacy artifact file is missing", { code: "trickplay.recovery_artifact_missing" });
		}
		const storageKey = createTrickplayStorageKey(to, current.filePath, pathKey, artifact.id);
		const destination = resolveArtifactPath(storageKey);
		if (await fileExists(destination)) {
			throw new DomainError("conflict", "Recovery destination already exists", { code: "trickplay.recovery_destination_exists" });
		}
		if (await mediaArtifactsRepository.findById(artifact.id)) {
			throw new DomainError("conflict", "Recovery artifact is already registered", { code: "trickplay.recovery_artifact_exists" });
		}
		prepared.push({ id: artifact.id, contentType, storageKey, from, destination, size: stats.size });
	}

	return prepared;
}

/** Copies the blobs and rewrites the cue URLs; returns the cue count, or undefined when there is no cue track. */
async function copyLegacyArtifacts(
	prepared: readonly PreparedLegacyArtifact[],
	oldMediaFileId: string,
	mediaFileId: string,
	written: string[],
): Promise<number | undefined> {
	let cueCount: number | undefined;
	for (const artifact of prepared) {
		await createDirectory(dirname(artifact.destination));
		if (isSidecarStorageKey(artifact.storageKey)) suppressWatcherPath(artifact.destination);
		if (artifact.contentType === "text/vtt") {
			const rewritten = rewriteCueUrls(await file(artifact.from).text(), oldMediaFileId, mediaFileId);
			await writeFileAtomic(artifact.destination, rewritten);
			written.push(artifact.destination);
			cueCount = (cueCount ?? 0) + (rewritten.match(/-->/g) ?? []).length;
			continue;
		}
		await copyFile(artifact.from, artifact.destination);
		written.push(artifact.destination);
	}

	return cueCount;
}

export interface TrickplayRecoveryItemResult {
	readonly directory: string;
	readonly oldMediaFileId: string;
	readonly status: "recovered" | "dry-run" | "skipped" | "failed" | "unmapped";
	readonly mediaFileId?: string;
	readonly artifacts: number;
	readonly bytes: number;
	readonly reason?: string;
	readonly code?: string;
}

export interface TrickplayRecoveryResult {
	readonly fromBackup: string | null;
	readonly to: StorageMode;
	readonly dryRun: boolean;
	readonly items: TrickplayRecoveryItemResult[];
	readonly recovered: number;
	readonly bytes: number;
}

export interface TrickplayRecoveryOptions {
	/** The previous database; without it every legacy directory is reported as unmapped. */
	readonly backupPath?: string | null | undefined;
	readonly to?: StorageMode | undefined;
	readonly dryRun?: boolean | undefined;
	readonly signal?: AbortSignal | undefined;
}

function unmappedItem(directory: LegacyArtifactDirectory, reason: string): TrickplayRecoveryItemResult {
	return {
		directory: directory.path,
		oldMediaFileId: basename(directory.path),
		status: "unmapped",
		artifacts: 0,
		bytes: directory.bytes,
		reason,
	};
}

function failureItem(directory: LegacyArtifactDirectory, error: unknown): TrickplayRecoveryItemResult {
	const code = error instanceof DomainError ? error.code : "trickplay.recovery_failed";
	const conflict = code === "trickplay.recovery_destination_exists" || code === "trickplay.recovery_artifact_exists";
	const base = { directory: directory.path, oldMediaFileId: basename(directory.path), artifacts: 0, bytes: 0, code };

	return conflict ? { ...base, status: "skipped", reason: "destination-exists" } : { ...base, status: "failed" };
}

async function recoverLegacyGeneration(
	directory: LegacyArtifactDirectory,
	target: { backup: LegacyBackupReader; to: StorageMode; dryRun: boolean },
): Promise<TrickplayRecoveryItemResult> {
	const oldMediaFileId = basename(directory.path);
	const backupMedia = target.backup.readMediaFile(oldMediaFileId);
	if (!backupMedia) return unmappedItem(directory, "backup-media-file-missing");

	const filePath = normalizePath(resolve(backupMedia.filePath));
	const current = await mediaRepository.findByFilePath({
		filePath,
		fields: parseFields({ fields: "id,filePath,size,sourceMtimeMs" }),
	});
	if (!current) return unmappedItem(directory, "current-media-file-missing");
	// The same row id now names another path: the path in the backup belongs to a
	// different file, so it must not be guessed.
	const reused = (await mediaRepository.findPathsByIds([oldMediaFileId])).get(oldMediaFileId);
	if (reused && normalizePath(resolve(reused.filePath)) !== filePath) {
		return { ...unmappedItem(directory, "media-file-path-changed"), mediaFileId: current.id };
	}

	const artifacts = target.backup.readArtifacts(oldMediaFileId);
	if (artifacts.length === 0) return { ...unmappedItem(directory, "backup-artifacts-missing"), mediaFileId: current.id };

	const pathKey = computeTrickplayPathKey(current.filePath);
	const prepared = await prepareLegacyArtifacts(artifacts, directory.path, current, target.to, pathKey);
	const item = { directory: directory.path, oldMediaFileId, mediaFileId: current.id, artifacts: prepared.length };
	const bytes = prepared.reduce((sum, artifact) => sum + artifact.size, 0);
	if (target.dryRun) return { ...item, status: "dry-run", bytes, reason: "would-recover" };

	const written: string[] = [];
	try {
		// awaits: sequential — files land before the rows that name them, and the manifest last
		const cueCount = await copyLegacyArtifacts(prepared, oldMediaFileId, current.id, written);
		await mediaArtifactsService.adoptStored(
			CORE_ARTIFACTS_OWNER,
			prepared.map((artifact) => ({
				id: artifact.id,
				mediaFileId: current.id,
				kind: TRICKPLAY_ARTIFACT_KIND,
				contentType: artifact.contentType,
				storageKey: artifact.storageKey,
			})),
			{ allowedRoots: [resolveTrickplayDirectory(target.to, current.filePath, pathKey)] },
		);
		await writeTrickplayManifest({
			filePath: current.filePath,
			pathKey,
			size: current.size,
			mtimeMs: current.sourceMtimeMs,
			frames: cueCount ?? prepared.length,
			sprites: prepared.filter((artifact) => artifact.contentType === "image/webp").length,
			storageMode: target.to,
			artifacts: prepared.map((artifact) => ({
				id: artifact.id,
				contentType: artifact.contentType,
				storageKey: artifact.storageKey,
			})),
		});
		await rm(directory.path, { recursive: true, force: true });
	} catch (error) {
		// The old directory is untouched, so a retry starts from the same state.
		try {
			await mediaArtifactsRepository.delete({ ids: prepared.map((artifact) => artifact.id) });
		} catch {
			// Best effort: the copied files go next, and the next run reports a leftover row as a conflict.
		}
		for (let index = written.length - 1; index >= 0; index--) {
			const path = written[index];
			if (path) await deleteFile(path);
		}
		throw error;
	}

	return { ...item, status: "recovered", bytes };
}

/**
 * Recovers generations written before the path-keyed layout. Their directory
 * names are old media file ids, so only a backup of the previous database can
 * say which video they belong to; without it everything is reported as
 * unmapped instead of guessed. A matching row is mapped by normalized
 * `file_path`, the sprites are copied to the current video's path key, the cue
 * URLs are rewritten to the current media file id, and the old directory is
 * removed only after the files, rows and manifest are safely written.
 */
export async function recoverLegacyTrickplayGenerations(options: TrickplayRecoveryOptions = {}): Promise<TrickplayRecoveryResult> {
	const to = options.to ?? "global";
	const dryRun = options.dryRun === true;
	const directories = await legacyArtifactDirectories();
	const backupPath = options.backupPath ? resolve(options.backupPath) : null;
	if (!backupPath) {
		return {
			fromBackup: null,
			to,
			dryRun,
			items: directories.map((directory) => unmappedItem(directory, "no-backup")),
			recovered: 0,
			bytes: 0,
		};
	}

	const stats = await getFileStats(backupPath);
	if (!stats?.isFile()) {
		throw new DomainError("validation", `Backup database not found: ${backupPath}`, { code: "trickplay.recovery_backup_missing" });
	}
	let backup: LegacyBackupReader;
	try {
		backup = openLegacyBackup(backupPath);
	} catch (error) {
		if (error instanceof DomainError) throw error;
		throw new DomainError("validation", `Backup database cannot be read: ${backupPath}`, {
			code: "trickplay.recovery_backup_invalid",
			cause: error,
		});
	}

	const items: TrickplayRecoveryItemResult[] = [];
	try {
		for (const directory of directories) {
			throwIfAborted(options.signal);
			try {
				items.push(await recoverLegacyGeneration(directory, { backup, to, dryRun }));
			} catch (error) {
				if (options.signal?.aborted) throw error;
				items.push(failureItem(directory, error));
			}
		}
	} finally {
		backup.close();
		// An aborted sweep rethrows out of the loop (and a failed generation
		// deleted rows directly), so the totals must be dropped here, not only
		// on the success path below.
		await mediaArtifactsService.invalidateByteTotals();
	}

	const recovered = items.filter((item) => item.status === "recovered");

	return {
		fromBackup: backupPath,
		to,
		dryRun,
		items,
		recovered: recovered.length,
		bytes: recovered.reduce((sum, item) => sum + item.bytes, 0),
	};
}
