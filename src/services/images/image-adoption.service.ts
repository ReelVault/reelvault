import { basename, resolve } from "node:path";

import { file } from "bun";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { imageRepository, type PersistedImageInput } from "@/repositories/images/images.repository";
import { type ImageManifest, type ImageManifestEntry, listImageManifests, readImageManifest } from "@/services/images/image-manifest.utils";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { createHash } from "@/utils/crypto/crypto.utils";
import { getFileStats } from "@/utils/filesystem/file.utils";
import { isSubpath, normalizePath } from "@/utils/filesystem/path.utils";
import { createImageStableKey } from "@/utils/images/image-storage.utils";
import { createLogger } from "@/utils/logging/logger.utils";

export type ImageAdoptionCode = "adopted" | "skipped" | "conflict" | "failed";

export interface ImageAdoptionItemResult {
	readonly imageType: string;
	readonly code: ImageAdoptionCode;
	readonly stableKey?: string | undefined;
}

export interface ImageAdoptionResult {
	readonly ownerStableKey: string;
	readonly dryRun: boolean;
	manifestState: "missing" | "invalid" | "mismatch" | "ok";
	items: ImageAdoptionItemResult[];
	counts: Record<ImageAdoptionCode, number>;
}

export interface ImageAdoptionScanResult {
	readonly dryRun: boolean;
	scannedOwners: number;
	results: ImageAdoptionResult[];
	totals: Record<ImageAdoptionCode, number>;
}

const adoptionLog = createLogger("ImageAdoptionService");
const ADOPTION_CODES: readonly ImageAdoptionCode[] = ["adopted", "skipped", "conflict", "failed"];

function emptyCounts(): Record<ImageAdoptionCode, number> {
	return { adopted: 0, skipped: 0, conflict: 0, failed: 0 };
}

function emptyResult(ownerStableKey: string, dryRun: boolean, manifestState: ImageAdoptionResult["manifestState"]): ImageAdoptionResult {
	return { ownerStableKey, dryRun, manifestState, items: [], counts: emptyCounts() };
}

function record(result: ImageAdoptionResult, item: ImageAdoptionItemResult): void {
	result.items.push(item);
	result.counts[item.code]++;
}

/**
 * A manifest entry is adoptable only when its blob is still the exact bytes the
 * manifest describes. The stable key is read from the manifest, never recomputed,
 * so URLs minted before a database reset keep pointing at the same image.
 */
async function toAdoptableImage(
	ownerStableKey: string,
	entry: ImageManifestEntry,
	signal?: AbortSignal,
): Promise<PersistedImageInput | undefined> {
	const { width, height } = entry;
	if (width === null || height === null || width <= 0 || height <= 0) return undefined;
	if (entry.stableKey !== createImageStableKey({ ownerStableKey, imageType: entry.imageType, sourceHash: entry.sourceHash })) {
		return undefined;
	}

	const localPath = normalizePath(resolve(entry.localPath));
	if (!isSubpath(localPath, resolve(serverConfig.paths.images))) return undefined;

	try {
		throwIfAborted(signal);
		const stats = await getFileStats(localPath);
		if (!stats?.isFile() || stats.size === 0 || stats.size !== entry.fileSize) return undefined;
		if (stats.size > serverConfig.images.maxUploadBytes) return undefined;

		const hasher = createHash("sha256");
		for await (const chunk of file(localPath).stream()) {
			throwIfAborted(signal);
			hasher.update(chunk);
		}
		if (hasher.digest("hex") !== entry.sourceHash) return undefined;

		return {
			localPath,
			contentType: entry.contentType,
			width,
			height,
			fileSize: stats.size,
			sourceHash: entry.sourceHash,
			stableKey: entry.stableKey,
		};
	} catch (error) {
		if (signal?.aborted) throw error;
		return undefined;
	}
}

function isConflicting(rows: ReadonlyArray<{ stableKey: string; localPath: string }>, candidate: PersistedImageInput): boolean {
	return rows.some((row) => row.stableKey !== candidate.stableKey || normalizePath(row.localPath) !== candidate.localPath);
}

function isIdentical(rows: ReadonlyArray<{ stableKey: string; localPath: string }>, candidate: PersistedImageInput): boolean {
	return rows.some((row) => row.stableKey === candidate.stableKey && normalizePath(row.localPath) === candidate.localPath);
}

/**
 * Finds an artwork already on disk for an owner whose database row is gone.
 * Processing uses it to relink the owner instead of downloading the image again.
 */
export async function findAdoptableImage(
	ownerStableKey: string,
	imageType: string,
	signal?: AbortSignal,
): Promise<PersistedImageInput | undefined> {
	const manifest = await readImageManifest(serverConfig.paths.images, ownerStableKey);
	if (!manifest || manifest.ownerStableKey !== ownerStableKey) return undefined;

	// Newest entry first with an early exit, so no fan-out here: hashing every
	// entry to parallelise would cost more than the first match usually saves.
	for (let index = manifest.entries.length - 1; index >= 0; index--) {
		const entry = manifest.entries[index];
		if (!entry || entry.imageType !== imageType) continue;

		const candidate = await toAdoptableImage(ownerStableKey, entry, signal);
		if (!candidate) continue;

		const rows = await imageRepository.findImageAdoptionRows(candidate.stableKey, candidate.localPath);
		if (isConflicting(rows, candidate)) continue;

		return candidate;
	}

	return undefined;
}

/**
 * Database phase of adoption, kept sequential and in manifest order: the
 * repository reads and inserts run on the one SQLite connection, while the
 * candidates arrive already hashed by the parallel file phase.
 */
async function adoptFromCandidates(
	ownerStableKey: string,
	manifest: ImageManifest,
	candidates: ReadonlyArray<PersistedImageInput | undefined>,
	dryRun: boolean,
	signal?: AbortSignal,
): Promise<ImageAdoptionResult> {
	const result = emptyResult(ownerStableKey, dryRun, "ok");

	for (const [index, entry] of manifest.entries.entries()) {
		throwIfAborted(signal);
		const candidate = candidates[index];
		if (!candidate) {
			record(result, { imageType: entry.imageType, code: "failed" });
			continue;
		}

		const rows = await imageRepository.findImageAdoptionRows(candidate.stableKey, candidate.localPath);
		if (isConflicting(rows, candidate)) {
			record(result, { imageType: entry.imageType, code: "conflict", stableKey: candidate.stableKey });
			continue;
		}
		if (isIdentical(rows, candidate)) {
			record(result, { imageType: entry.imageType, code: "skipped", stableKey: candidate.stableKey });
			continue;
		}
		if (!dryRun) {
			const inserted = await imageRepository.adoptImage(candidate);
			if (!inserted) {
				record(result, { imageType: entry.imageType, code: "skipped", stableKey: candidate.stableKey });
				continue;
			}
		}
		record(result, { imageType: entry.imageType, code: "adopted", stableKey: candidate.stableKey });
	}

	adoptionLog.info("Adopted images from manifest", { ownerStableKey, dryRun, counts: result.counts });

	return result;
}

/**
 * Registers `images` rows for blobs described by an owner's manifest. In a dry
 * run `adopted` means "eligible": no row is written. Each entry reports its own
 * stable code so an admin run can tell a bad blob from a row owned by someone else.
 */
export async function adoptImagesForOwner({
	ownerStableKey,
	dryRun = false,
	signal,
}: {
	ownerStableKey: string;
	dryRun?: boolean | undefined;
	signal?: AbortSignal | undefined;
}): Promise<ImageAdoptionResult> {
	const result = emptyResult(ownerStableKey, dryRun, "ok");
	const manifest = await readImageManifest(serverConfig.paths.images, ownerStableKey);
	if (!manifest) {
		result.manifestState = "missing";

		return result;
	}
	if (manifest.ownerStableKey !== ownerStableKey) {
		result.manifestState = "mismatch";

		return result;
	}

	const candidates = await mapConcurrent(
		manifest.entries,
		systemResourcesService.getIoConcurrency(),
		(entry) => toAdoptableImage(ownerStableKey, entry, signal),
		signal,
	);

	return await adoptFromCandidates(ownerStableKey, manifest, candidates, dryRun, signal);
}

/** Walks every manifest under the images root and adopts its entries, or reports what would be adopted. */
export async function scanImagesForAdoption({
	dryRun = false,
	ownerStableKey,
	signal,
}: {
	dryRun?: boolean | undefined;
	ownerStableKey?: string | undefined;
	signal?: AbortSignal | undefined;
} = {}): Promise<ImageAdoptionScanResult> {
	const scan: ImageAdoptionScanResult = { dryRun, scannedOwners: 0, results: [], totals: emptyCounts() };

	const listed = await listImageManifests(serverConfig.paths.images);
	const eligible = listed.map(({ manifest }) =>
		manifest && (!ownerStableKey || manifest.ownerStableKey === ownerStableKey) ? manifest : undefined,
	);

	// Flatten every included owner's entries into one bounded fan-out, so the
	// concurrent file reads stay capped across owners, not per owner.
	const jobs: Array<{ manifestIndex: number; ownerStableKey: string; entry: ImageManifestEntry }> = [];
	for (let manifestIndex = 0; manifestIndex < eligible.length; manifestIndex++) {
		const manifest = eligible[manifestIndex];
		if (!manifest) continue;
		for (const entry of manifest.entries) jobs.push({ manifestIndex, ownerStableKey: manifest.ownerStableKey, entry });
	}

	const prepared = await mapConcurrent(
		jobs,
		systemResourcesService.getIoConcurrency(),
		(job) => toAdoptableImage(job.ownerStableKey, job.entry, signal),
		signal,
	);

	const candidatesByManifest: Array<Array<PersistedImageInput | undefined>> = listed.map(() => []);
	for (let jobIndex = 0; jobIndex < jobs.length; jobIndex++) {
		const job = jobs[jobIndex];
		if (!job) continue;
		candidatesByManifest[job.manifestIndex]?.push(prepared[jobIndex]);
	}

	// Database phase, in listed order: invalid manifests keep their slot and
	// owners filtered out by `ownerStableKey` produce no result, as before.
	for (let index = 0; index < listed.length; index++) {
		throwIfAborted(signal);
		const item = listed[index];
		if (!item) continue;
		if (!item.manifest) {
			scan.results.push(emptyResult(basename(item.path, ".json"), dryRun, "invalid"));
			continue;
		}
		const manifest = eligible[index];
		if (!manifest) continue;

		scan.results.push(await adoptFromCandidates(manifest.ownerStableKey, manifest, candidatesByManifest[index] ?? [], dryRun, signal));
	}

	for (const result of scan.results) {
		scan.scannedOwners++;
		for (const code of ADOPTION_CODES) scan.totals[code] += result.counts[code];
	}

	return scan;
}
