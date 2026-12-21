import { copyFile, readdir, rename, rm, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import { file } from "bun";

import { serverConfig } from "@/config/server/server.config";
import { CORE_ARTIFACTS_OWNER } from "@/integrations/drizzle-orm/constants/media-artifacts.constants";
import { collectKeysetPages } from "@/integrations/drizzle-orm/query/keyset/keyset-pages.utils";
import { createLocalStableKey } from "@/integrations/drizzle-orm/utils/stable-key.utils";
import { isCoreTrickplayArtifact } from "@/modules/trickplay/trickplay-artifacts.utils";
import {
	computeTrickplayPathKey,
	createTrickplayStorageKey,
	isSidecarStorageKey,
	resolveArtifactPath,
	resolveTrickplayDirectory,
	toTrickplayManifestContentType,
	type TrickplayManifest,
	type TrickplayManifestArtifact,
} from "@/modules/trickplay/trickplay-storage.utils";
import { mediaArtifactsRepository } from "@/repositories/artifacts/media-artifacts.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { mediaArtifactsService } from "@/services/artifacts/media-artifacts.service";
import {
	directoryHasTrickplayManifest,
	readTrickplayManifest,
	removeTrickplayManifest,
	writeTrickplayManifest,
} from "@/services/trickplay/trickplay-adoption.service";
import { createLoopYielder } from "@/utils/async/event-loop.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { fileExists, getFileStats } from "@/utils/filesystem/file.utils";
import { suppressWatcherPath } from "@/utils/filesystem/watcher-write-suppression.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { withStorageHealth } from "@/utils/storage/storage-health.ports";

const migrationLog = createLogger("TrickplayStorageMigrationService");

/** Artifact rows read per page when collecting the directories artifacts still reference. */
const ARTIFACT_REFERENCE_PAGE_SIZE = 500;
/** Time slice between event-loop hand-backs while collecting referenced artifact directories. */
const ARTIFACT_REFERENCE_SLICE_MS = 2;

type ArtifactRow = Awaited<ReturnType<typeof mediaArtifactsRepository.findByPluginId>>[number];
export type StorageMode = "global" | "sidecar";

export interface TrickplayStorageReport {
	readonly generations: number;
	readonly global: number;
	readonly sidecar: number;
	readonly withManifest: number;
	readonly orphanDirectories: number;
	readonly orphanBytes: number;
}

export interface TrickplayStorageItemResult {
	readonly mediaFileId: string;
	readonly status: "moved" | "skipped" | "dry-run" | "failed";
	readonly from?: StorageMode;
	readonly to?: StorageMode;
	readonly reason?: string;
	readonly code?: string;
}

export interface TrickplayStorageMigrationResult {
	readonly to: StorageMode;
	readonly dryRun: boolean;
	readonly items: TrickplayStorageItemResult[];
}

export function modeOf(row: ArtifactRow): StorageMode {
	return isSidecarStorageKey(row.storageKey) ? "sidecar" : "global";
}

export function firstRow(rows: readonly ArtifactRow[]): ArtifactRow {
	const row = rows[0];
	if (!row) throw new DomainError("internal", "Trickplay generation has no artifacts", { code: "trickplay.migration_empty_generation" });

	return row;
}

function isCrossDevice(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "EXDEV";
}

export function groupByMediaFileId(rows: readonly ArtifactRow[]): Map<string, ArtifactRow[]> {
	const groups = new Map<string, ArtifactRow[]>();
	for (const row of rows) {
		const group = groups.get(row.mediaFileId) ?? [];
		group.push(row);
		groups.set(row.mediaFileId, group);
	}

	return groups;
}

/**
 * Generations written before manifests existed have none; frames and sprites are recoverable from the rows and the
 * cue track, which is all a move needs.
 */
export async function reconstructManifest(rows: readonly ArtifactRow[], filePath: string): Promise<TrickplayManifest | undefined> {
	const sprites = rows.filter((row) => row.contentType === "image/webp").length;
	const cueTrack = rows.find((row) => row.contentType === "text/vtt");
	if (sprites === 0 || !cueTrack) return undefined;
	// Bounded like every manifest read: a sidecar cue track on a dead mount must
	// not hang the boot-time upgrade. `storage.unavailable` propagates; a
	// timeout or a missing file reads as no cue track, exactly as before.
	const cuePath = resolveArtifactPath(cueTrack.storageKey);
	const stats = await getFileStats(cuePath);
	if (!stats?.isFile()) return undefined;

	let vtt: string;
	try {
		vtt = await withStorageHealth(cuePath, (target) => file(target).text(), { label: `read cue track ${cuePath}` });
	} catch (error) {
		if (error instanceof DomainError && error.code === "storage.unavailable") throw error;
		vtt = "";
	}
	const frames = vtt.split("#xywh=").length - 1;
	if (frames === 0) return undefined;

	return {
		version: 1,
		pathKey: computeTrickplayPathKey(filePath),
		filePath,
		size: null,
		mtimeMs: null,
		frames,
		sprites,
		artifacts: rows.map((row) => ({
			id: row.id,
			contentType: toTrickplayManifestContentType(row.contentType),
			storageKey: row.storageKey,
		})),
	};
}

export async function coreTrickplayRows(): Promise<ArtifactRow[]> {
	const rows = await mediaArtifactsRepository.findByPluginId(CORE_ARTIFACTS_OWNER);

	return rows.filter((row) => isCoreTrickplayArtifact(row));
}

async function artifactDirectories(): Promise<string[]> {
	const root = serverConfig.paths.artifacts;
	const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
	const directories: string[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		if (entry.name !== "trickplay") {
			directories.push(join(root, entry.name));
			continue;
		}
		const buckets = await readdir(join(root, "trickplay"), { withFileTypes: true }).catch(() => []);
		for (const bucket of buckets.filter((item) => item.isDirectory())) {
			const keys = await readdir(join(root, "trickplay", bucket.name), { withFileTypes: true }).catch(() => []);
			for (const key of keys.filter((item) => item.isDirectory())) {
				directories.push(join(root, "trickplay", bucket.name, key.name));
			}
		}
	}

	return directories;
}

async function directorySize(directory: string): Promise<number> {
	const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
	let bytes = 0;
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		bytes += (await getFileStats(join(directory, entry.name)))?.size ?? 0;
	}

	return bytes;
}

/** Directories that look like old generations but are not reachable from any row or manifest. */
export async function findOrphanTrickplayDirectories(): Promise<Array<{ path: string; bytes: number }>> {
	const referenced = new Set<string>();
	const yieldLoop = createLoopYielder(ARTIFACT_REFERENCE_SLICE_MS);
	await collectKeysetPages({
		pageSize: ARTIFACT_REFERENCE_PAGE_SIZE,
		fetchPage: (cursor) => mediaArtifactsRepository.findStorageKeyPageAfterId(cursor, ARTIFACT_REFERENCE_PAGE_SIZE),
		onPage: (rows) => {
			for (const row of rows) referenced.add(dirname(resolveArtifactPath(row.storageKey)));
		},
		betweenPages: async () => {
			const handedBack = yieldLoop();
			if (handedBack) await handedBack;
		},
	});
	const orphans: Array<{ path: string; bytes: number }> = [];
	for (const directory of await artifactDirectories()) {
		if (referenced.has(directory) || (await directoryHasTrickplayManifest(directory))) continue;
		const bytes = await directorySize(directory);
		if (bytes > 0) orphans.push({ path: directory, bytes });
	}

	return orphans;
}

export async function reportTrickplayStorage(): Promise<TrickplayStorageReport> {
	const groups = groupByMediaFileId(await coreTrickplayRows());
	const paths = await mediaRepository.findPathsByIds([...groups.keys()]);
	let globalCount = 0;
	let sidecarCount = 0;
	let withManifest = 0;
	for (const [mediaFileId, rows] of groups) {
		if (modeOf(firstRow(rows)) === "sidecar") sidecarCount++;
		else globalCount++;
		const source = paths.get(mediaFileId);
		const directory = dirname(resolveArtifactPath(firstRow(rows).storageKey));
		if (source && (await readTrickplayManifest(directory, computeTrickplayPathKey(source.filePath)))) withManifest++;
	}
	const orphans = await findOrphanTrickplayDirectories();

	return {
		generations: groups.size,
		global: globalCount,
		sidecar: sidecarCount,
		withManifest,
		orphanDirectories: orphans.length,
		orphanBytes: orphans.reduce((sum, orphan) => sum + orphan.bytes, 0),
	};
}

async function moveArtifact(from: string, to: string): Promise<void> {
	await createDirectory(dirname(to));
	if (await fileExists(to)) {
		throw new DomainError("conflict", "Trickplay migration destination already exists", {
			code: "trickplay.migration_destination_exists",
		});
	}
	if (isSidecarStorageKey(to) || isSidecarStorageKey(from)) {
		suppressWatcherPath(from);
		suppressWatcherPath(to);
	}
	try {
		await rename(from, to);
	} catch (error) {
		if (!isCrossDevice(error)) throw error;
		try {
			// awaits: sequential — the copy completes before the source is removed
			await copyFile(from, to);
			await unlink(from);
		} catch (copyError) {
			// A failed copy leaves a partial destination (and a failed source
			// unlink leaves both copies): either blocks a retry at the
			// destination-exists check above, sidecar destinations included,
			// where no orphan sweep looks. Remove the destination best-effort
			// so the move is all-or-nothing before the error propagates.
			try {
				await unlink(to);
			} catch (cleanupError) {
				migrationLog.warn("Failed to remove the partial trickplay migration destination", {
					from,
					to,
					error: cleanupError,
				});
			}
			throw copyError;
		}
	}
}

interface MoveGenerationOptions {
	readonly rows: readonly ArtifactRow[];
	readonly to: StorageMode;
	readonly manifest: TrickplayManifest;
	readonly filePath: string;
	readonly size: number | null;
	readonly mtimeMs: number | null;
}

/** Undoes the moves newest-first; every failure is collected so one bad restore never hides the rest. */
async function restoreMovedArtifacts(moved: ReadonlyArray<{ from: string; to: string }>, failures: unknown[]): Promise<void> {
	for (let index = moved.length - 1; index >= 0; index--) {
		const entry = moved[index];
		if (!entry) continue;
		try {
			// The same move as forward: a plain rename cannot cross devices back.
			await moveArtifact(entry.to, entry.from);
		} catch (rollbackError) {
			failures.push(rollbackError);
		}
	}
}

async function moveGeneration(options: MoveGenerationOptions): Promise<void> {
	const { rows, to, manifest, filePath, size, mtimeMs } = options;
	const pathKey = computeTrickplayPathKey(filePath);
	const directoryOfFirstRow = dirname(resolveArtifactPath(firstRow(rows).storageKey));
	const destinationDirectory = resolveTrickplayDirectory(to, filePath, pathKey);
	const moved: Array<{ from: string; to: string }> = [];
	let storageUpdated = false;
	let manifestWriteStarted = false;
	try {
		const artifacts: TrickplayManifestArtifact[] = [];
		for (const row of rows) {
			const from = resolveArtifactPath(row.storageKey);
			const storageKey = createTrickplayStorageKey(to, filePath, pathKey, row.id);
			const destination = resolveArtifactPath(storageKey);
			await moveArtifact(from, destination);
			moved.push({ from, to: destination });
			artifacts.push({ id: row.id, contentType: toTrickplayManifestContentType(row.contentType), storageKey });
		}
		await mediaArtifactsRepository.updateStorage(
			artifacts.map((artifact) => ({
				id: artifact.id,
				storageKey: artifact.storageKey,
				stableKey: createLocalStableKey({ namespace: "media-artifact", value: `${CORE_ARTIFACTS_OWNER}:${artifact.storageKey}` }),
			})),
		);
		storageUpdated = true;
		manifestWriteStarted = true;
		// awaits: sequential — the new manifest is stored before the old one is removed
		await writeTrickplayManifest({
			filePath,
			pathKey,
			size,
			mtimeMs,
			frames: manifest.frames,
			sprites: manifest.sprites,
			storageMode: to,
			artifacts,
		});
		// The old manifest would keep the abandoned location adoption-eligible.
		await removeTrickplayManifest(directoryOfFirstRow, pathKey).catch(() => {
			// A stale manifest in an unwritable directory is harmless; the new one is already stored.
		});
	} catch (error) {
		const rollbackFailures: unknown[] = [];
		// Rows first: while they still name the new keys, the files at the old keys
		// are unreachable, so the previous storage is restored before any file moves.
		if (storageUpdated) {
			try {
				await mediaArtifactsRepository.updateStorage(
					rows.map((row) => ({ id: row.id, storageKey: row.storageKey, stableKey: row.stableKey })),
				);
			} catch (rollbackError) {
				rollbackFailures.push(rollbackError);
			}
		}
		// A manifest the failed write left behind would keep the abandoned location adoption-eligible.
		if (manifestWriteStarted) {
			try {
				await removeTrickplayManifest(destinationDirectory, pathKey);
			} catch (rollbackError) {
				rollbackFailures.push(rollbackError);
			}
		}
		await restoreMovedArtifacts(moved, rollbackFailures);
		if (rollbackFailures.length > 0) {
			throw new DomainError("internal", "Trickplay migration failed and its rollback could not fully restore the previous storage", {
				code: "trickplay.migration_rollback_failed",
				cause: error,
			});
		}
		throw error;
	}
}

export interface TrickplayStorageMigrationOptions {
	readonly to: StorageMode;
	readonly libraryId?: string | undefined;
	readonly dryRun?: boolean;
}

/** Moves whole generations; one bad library never rolls back the other files. */
export async function migrateTrickplayStorage(options: TrickplayStorageMigrationOptions): Promise<TrickplayStorageMigrationResult> {
	const groups = groupByMediaFileId(await coreTrickplayRows());
	const paths = await mediaRepository.findPathsByIds([...groups.keys()]);
	const items: TrickplayStorageItemResult[] = [];

	for (const [mediaFileId, rows] of groups) {
		const source = paths.get(mediaFileId);
		if (!source || (options.libraryId && source.libraryId !== options.libraryId)) continue;
		const from = modeOf(firstRow(rows));
		if (from === options.to) {
			items.push({ mediaFileId, status: "skipped", from, to: options.to, reason: "already-there" });
			continue;
		}
		const sourceDirectory = dirname(resolveArtifactPath(firstRow(rows).storageKey));
		const manifest =
			(await readTrickplayManifest(sourceDirectory, computeTrickplayPathKey(source.filePath))) ??
			(await reconstructManifest(rows, source.filePath).catch(() => null));
		if (!manifest) {
			items.push({ mediaFileId, status: "failed", from, to: options.to, code: "trickplay.migration_manifest_missing" });
			continue;
		}
		if (options.dryRun) {
			items.push({ mediaFileId, status: "dry-run", from, to: options.to, reason: "would-move" });
			continue;
		}
		try {
			await moveGeneration({ rows, to: options.to, manifest, filePath: source.filePath, size: source.size, mtimeMs: source.sourceMtimeMs });
			items.push({ mediaFileId, status: "moved", from, to: options.to });
		} catch (error) {
			items.push({
				mediaFileId,
				status: "failed",
				from,
				to: options.to,
				code: error instanceof DomainError ? error.code : "trickplay.migration_failed",
			});
		}
	}

	await mediaArtifactsService.invalidateByteTotals();
	return { to: options.to, dryRun: options.dryRun === true, items };
}

export interface DeleteOrphansOptions {
	readonly dryRun?: boolean | undefined;
	readonly confirm?: boolean;
	/** Restrict a confirmed deletion to the paths the administrator reviewed. */
	readonly onlyPaths?: readonly string[] | undefined;
}

export async function deleteOrphanTrickplayDirectories(options: DeleteOrphansOptions): Promise<{
	dryRun: boolean;
	deleted: number;
	bytes: number;
	paths: string[];
}> {
	const allOrphans = await findOrphanTrickplayDirectories();
	const orphans = options.onlyPaths ? allOrphans.filter((orphan) => options.onlyPaths?.includes(orphan.path)) : allOrphans;
	if (options.dryRun || !options.confirm) return { dryRun: true, deleted: 0, bytes: 0, paths: orphans.map((orphan) => orphan.path) };

	let deleted = 0;
	let bytes = 0;
	for (const orphan of orphans) {
		await rm(orphan.path, { recursive: true, force: true });
		deleted++;
		bytes += orphan.bytes;
	}
	await mediaArtifactsService.invalidateByteTotals();

	return { dryRun: false, deleted, bytes, paths: orphans.map((orphan) => orphan.path) };
}
