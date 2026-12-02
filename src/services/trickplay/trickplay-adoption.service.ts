import { dirname, join, resolve } from "node:path";
import { file } from "bun";
import { CORE_ARTIFACTS_OWNER } from "@/integrations/drizzle-orm/constants/media-artifacts.constants";
import { assertCoreArtifactsBudget, isStorageBudgetError } from "@/modules/artifacts/artifacts-budget.utils";
import { TRICKPLAY_ARTIFACT_KIND } from "@/modules/trickplay/trickplay-artifacts.utils";
import {
	parseTrickplayManifest,
	resolveArtifactPath,
	resolveTrickplayDirectory,
	serializeTrickplayManifest,
	TRICKPLAY_MANIFEST_FILE,
	type TrickplayManifest,
	type TrickplayManifestArtifact,
} from "@/modules/trickplay/trickplay-storage.utils";
import { mediaArtifactsService } from "@/services/artifacts/media-artifacts.service";
import { DomainError } from "@/utils/domain.errors";
import { getFileStats, writeFileIfChanged } from "@/utils/file.utils";
import { createLogger } from "@/utils/logger.utils";
import { isSubpath, normalizePath, resolveConfinedRealPath } from "@/utils/path.utils";
import { suppressWatcherPath } from "@/utils/watcher-write-suppression.utils";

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
	const paths: string[] = [];
	for (const artifact of manifest.artifacts) {
		let artifactPath: string;
		try {
			artifactPath = resolveArtifactPath(artifact.storageKey);
		} catch (error) {
			if (error instanceof DomainError && error.code === "artifact.invalid_storage_key") return undefined;
			throw error;
		}
		if (!isSubpath(artifactPath, directory)) return undefined;
		const real = await resolveConfinedRealPath(artifactPath, [directory]);
		if (real.status !== "confined") return undefined;
		paths.push(real.path);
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
	const storedBytes = await mediaArtifactsService.getStoredBytes(CORE_ARTIFACTS_OWNER);
	const bytesByVolume = new Map<string, number>();
	for (const spec of specs) {
		const storagePath = resolveArtifactPath(spec.storageKey);
		const stats = await getFileStats(storagePath);
		const root = resolve(dirname(storagePath));
		bytesByVolume.set(root, (bytesByVolume.get(root) ?? 0) + (stats?.size ?? 0));
	}

	for (const [root, incomingBytes] of bytesByVolume) {
		await assertCoreArtifactsBudget(storedBytes + incomingBytes, incomingBytes, undefined, 0, join(root, "adoption-check"));
	}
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
		const manifestFile = file(join(directory, TRICKPLAY_MANIFEST_FILE));
		if (!(await manifestFile.exists())) continue;
		const manifest = parseTrickplayManifest(await manifestFile.text());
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
	const manifestPath = join(resolveTrickplayDirectory(params.storageMode, params.filePath, params.pathKey), TRICKPLAY_MANIFEST_FILE);
	suppressWatcherPath(manifestPath);
	await writeFileIfChanged(manifestPath, serializeTrickplayManifest(manifest));
}
