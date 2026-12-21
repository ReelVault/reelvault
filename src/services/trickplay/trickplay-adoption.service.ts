import { rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { file } from "bun";

import { systemResourcesService } from "@/config/system-resources.service";
import { CORE_ARTIFACTS_OWNER } from "@/integrations/drizzle-orm/constants/media-artifacts.constants";
import { assertCoreArtifactsBudget, isStorageBudgetError } from "@/modules/artifacts/artifacts-budget.utils";
import { TRICKPLAY_ARTIFACT_KIND } from "@/modules/trickplay/trickplay-artifacts.utils";
import {
	isTrickplayManifestFileName,
	parseTrickplayManifest,
	resolveArtifactPath,
	resolveTrickplayDirectory,
	serializeTrickplayManifest,
	TRICKPLAY_MANIFEST_FILE,
	type TrickplayManifest,
	type TrickplayManifestArtifact,
	trickplayManifestFileName,
} from "@/modules/trickplay/trickplay-storage.utils";
import { mediaArtifactsService } from "@/services/artifacts/media-artifacts.service";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { listDirectoryEntries } from "@/utils/filesystem/directory.utils";
import { getFileStats, isRegularFile, writeFileIfChanged } from "@/utils/filesystem/file.utils";
import { createConfinedRealPathResolver, isSubpath, normalizePath } from "@/utils/filesystem/path.utils";
import { suppressWatcherPath } from "@/utils/filesystem/watcher-write-suppression.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { withStorageHealth } from "@/utils/storage/storage-health.ports";

export interface TrickplayAdoptionParams {
	readonly mediaFileId: string;
	readonly filePath: string;
	readonly size: number | null;
	readonly mtimeMs: number | null;
	readonly pathKey: string;
}

export interface TrickplayAdoptionResult {
	readonly frames: number;
	readonly sprites: number;
}

const adoptionLog = createLogger("TrickplayAdoptionService");

/** The manifest pins the video's path and source signature; a moved or edited file never inherits stale sprites. */
function manifestMatches(manifest: TrickplayManifest, params: TrickplayAdoptionParams): boolean {
	if (manifest.pathKey !== params.pathKey) return false;
	if (normalizePath(resolve(manifest.filePath)) !== normalizePath(resolve(params.filePath))) return false;
	// Without both signatures there is no way to tell a still-valid preview
	// from one written for a different version of the same path.
	if (params.size === null || params.mtimeMs === null) return false;
	if (manifest.size !== params.size || manifest.mtimeMs !== params.mtimeMs) return false;

	return manifest.frames > 0 && manifest.sprites > 0 && manifest.artifacts.length > 0;
}

/**
 * The manifest travels with the blobs and is untrusted: every key must stay in
 * the directory it was read from, even after a symlink is followed.
 */
async function resolveConfinedArtifactPaths(manifest: TrickplayManifest, directory: string): Promise<string[] | undefined> {
	const resolveConfined = createConfinedRealPathResolver([directory]);
	const outcomes = await mapConcurrent(manifest.artifacts, systemResourcesService.getIoConcurrency(), async (artifact) => {
		let artifactPath: string;
		try {
			artifactPath = resolveArtifactPath(artifact.storageKey);
		} catch (error) {
			if (error instanceof DomainError && error.code === "artifact.invalid_storage_key") return { status: "rejected" } as const;

			return { status: "error", error } as const;
		}
		if (!isSubpath(artifactPath, directory)) return { status: "rejected" } as const;
		try {
			const real = await resolveConfined(artifactPath);

			return real.status === "confined" ? ({ status: "ok", path: real.path } as const) : ({ status: "rejected" } as const);
		} catch (error) {
			return { status: "error", error } as const;
		}
	});
	const paths: string[] = [];
	for (const outcome of outcomes) {
		if (outcome.status === "error") throw outcome.error;
		if (outcome.status === "rejected") return undefined;
		paths.push(outcome.path);
	}

	return paths;
}

async function manifestBlobsExist(paths: readonly string[]): Promise<boolean> {
	const checks = await Promise.all(
		paths.map(async (artifactPath) => {
			const stats = await getFileStats(artifactPath);
			return stats?.isFile() === true && stats.size > 0;
		}),
	);

	return checks.every(Boolean);
}

/** Check each volume that holds the adopted blobs, not just the central artifacts disk. */
async function assertAdoptionBudget(specs: ReadonlyArray<{ storageKey: string }>): Promise<void> {
	// awaits: sequential — stored bytes are read before the artifact stats, so a profile failure surfaces before any stat failure, as before
	const storedBytes = await mediaArtifactsService.getStoredBytes(CORE_ARTIFACTS_OWNER);
	const outcomes = await mapConcurrent(specs, systemResourcesService.getIoConcurrency(), async (spec) => {
		try {
			const storagePath = resolveArtifactPath(spec.storageKey);
			const stats = await getFileStats(storagePath);

			return { root: resolve(dirname(storagePath)), size: stats?.size ?? 0 };
		} catch (error) {
			return { error } as const;
		}
	});
	const bytesByVolume = new Map<string, number>();
	for (const outcome of outcomes) {
		if ("error" in outcome) throw outcome.error;
		bytesByVolume.set(outcome.root, (bytesByVolume.get(outcome.root) ?? 0) + outcome.size);
	}

	for (const [root, incomingBytes] of bytesByVolume) {
		await assertCoreArtifactsBudget(storedBytes + incomingBytes, incomingBytes, undefined, 0, join(root, "adoption-check"));
	}
}

async function readManifestFile(path: string): Promise<TrickplayManifest | undefined> {
	// Bounded stat first: a sidecar directory on a dead mount must not hang the
	// caller (boot-time upgrade included). `storage.unavailable` from a degraded
	// root propagates; a missing file reads as no manifest.
	const stats = await getFileStats(path);
	if (!stats?.isFile()) return undefined;

	let text: string;
	try {
		text = await withStorageHealth(path, (target) => file(target).text(), { label: `read ${path}` });
	} catch (error) {
		if (error instanceof DomainError && error.code === "storage.unavailable") throw error;

		// A timeout, or a file that vanished between the stat and the read, reads
		// as no manifest: adoption and the boot-time upgrade skip this generation
		// instead of waiting on the mount forever.
		return undefined;
	}

	return parseTrickplayManifest(text);
}

/** The manifest of one video: its own file, else the legacy shared one when that one belongs to the same video. */
export async function readTrickplayManifest(directory: string, pathKey: string): Promise<TrickplayManifest | undefined> {
	const own = await readManifestFile(join(directory, trickplayManifestFileName(pathKey)));
	if (own) return own;
	const legacy = await readManifestFile(join(directory, TRICKPLAY_MANIFEST_FILE));

	return legacy?.pathKey === pathKey ? legacy : undefined;
}

/** Whether the video has a manifest under its own name, not just a legacy shared one. */
export async function hasOwnTrickplayManifest(directory: string, pathKey: string): Promise<boolean> {
	return await isRegularFile(join(directory, trickplayManifestFileName(pathKey)));
}

/**
 * Removes a manifest within the storage deadline, like the bounded reads: a
 * sidecar directory on a dead mount must not hang the boot-time upgrade or the
 * migration slot. The callback ignores the probe target and always removes
 * `path` itself (`force` makes the probe's run idempotent), so recovery probes
 * never aim the removal at the mount root.
 */
async function removeManifestFile(path: string): Promise<void> {
	await withStorageHealth(path, () => rm(path, { force: true }), { label: `remove ${path}` });
}

/** Removes one video's manifest, leaving a legacy shared file alone when it describes another video. */
export async function removeTrickplayManifest(directory: string, pathKey: string): Promise<void> {
	// awaits: sequential — the own manifest goes first, so a failure never leaves only the legacy file behind
	await removeManifestFile(join(directory, trickplayManifestFileName(pathKey)));
	const legacy = await readManifestFile(join(directory, TRICKPLAY_MANIFEST_FILE));
	if (legacy?.pathKey === pathKey) await removeManifestFile(join(directory, TRICKPLAY_MANIFEST_FILE));
}

/** Whether any readable manifest, of any video, sits in the directory. */
export async function directoryHasTrickplayManifest(directory: string): Promise<boolean> {
	// The bounded listing and the bounded manifest read: an unreadable or
	// unavailable directory simply has no readable manifest here.
	const entries = await listDirectoryEntries(directory);
	if (!entries) return false;

	for (const entry of entries) {
		if (!(entry.isFile && isTrickplayManifestFileName(entry.name))) continue;
		try {
			if (await readManifestFile(join(directory, entry.name))) return true;
		} catch {
			// Degraded storage on this entry: it is not a readable manifest.
		}
	}

	return false;
}

/**
 * A fresh database can reuse previews left on disk by an earlier one: the
 * artifact ids in the manifest are the ids in the cue track's URLs, so the
 * cue track keeps working after the rows are recreated.
 */
export async function adoptTrickplayPreviews(params: TrickplayAdoptionParams): Promise<TrickplayAdoptionResult | undefined> {
	const directories = [
		resolveTrickplayDirectory("global", params.filePath, params.pathKey),
		resolveTrickplayDirectory("sidecar", params.filePath, params.pathKey),
	];

	for (const directory of directories) {
		const manifest = await readTrickplayManifest(directory, params.pathKey);
		if (!(manifest && manifestMatches(manifest, params))) continue;
		const artifactPaths = await resolveConfinedArtifactPaths(manifest, directory);
		if (!(artifactPaths && (await manifestBlobsExist(artifactPaths)))) continue;

		const specs = manifest.artifacts.map((artifact) => ({
			id: artifact.id,
			mediaFileId: params.mediaFileId,
			kind: TRICKPLAY_ARTIFACT_KIND,
			contentType: artifact.contentType,
			storageKey: artifact.storageKey,
		}));
		try {
			// awaits: sequential — the budget gate runs before rows are registered
			await assertAdoptionBudget(specs);
			await mediaArtifactsService.adoptStored(CORE_ARTIFACTS_OWNER, specs, { allowedRoots: [directory] });
		} catch (error) {
			if (error instanceof DomainError && (error.code === "artifact.file_missing" || error.code === "artifact.invalid_storage_key"))
				continue;
			if (isStorageBudgetError(error)) continue;
			throw error;
		}

		adoptionLog.info("Adopted existing trickplay previews", {
			mediaFileId: params.mediaFileId,
			frames: manifest.frames,
			sprites: manifest.sprites,
			directory,
		});

		return { frames: manifest.frames, sprites: manifest.sprites };
	}

	return undefined;
}

export interface TrickplayManifestWriteParams {
	readonly filePath: string;
	readonly pathKey: string;
	readonly size: number | null;
	readonly mtimeMs: number | null;
	readonly frames: number;
	readonly sprites: number;
	readonly storageMode: "global" | "sidecar";
	readonly artifacts: readonly TrickplayManifestArtifact[];
}

/** Written last, so an incomplete generation can never be adopted. */
export async function writeTrickplayManifest(params: TrickplayManifestWriteParams): Promise<void> {
	const manifest: TrickplayManifest = {
		version: 1,
		pathKey: params.pathKey,
		filePath: normalizePath(resolve(params.filePath)),
		size: params.size,
		mtimeMs: params.mtimeMs,
		frames: params.frames,
		sprites: params.sprites,
		artifacts: params.artifacts,
	};
	const directory = resolveTrickplayDirectory(params.storageMode, params.filePath, params.pathKey);
	const manifestPath = join(directory, trickplayManifestFileName(params.pathKey));
	suppressWatcherPath(manifestPath);
	// awaits: sequential — the new manifest is stored before the legacy one is judged superseded and removed
	await writeFileIfChanged(manifestPath, serializeTrickplayManifest(manifest));
	// A legacy shared manifest of this same video is now superseded; another video's stays.
	const legacy = await readManifestFile(join(directory, TRICKPLAY_MANIFEST_FILE));
	if (legacy?.pathKey === params.pathKey) {
		suppressWatcherPath(join(directory, TRICKPLAY_MANIFEST_FILE));
		await removeManifestFile(join(directory, TRICKPLAY_MANIFEST_FILE));
	}
}
