import { basename, resolve } from "node:path";
import { file } from "bun";
import { serverConfig } from "@/config/server/server.config";
import { imageRepository, type PersistedImageInput } from "@/repositories/images/images.repository";
import { type ImageManifestEntry, listImageManifests, readImageManifest } from "@/services/images/image-manifest.utils";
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
async function toAdoptableImage(ownerStableKey: string, entry: ImageManifestEntry): Promise<PersistedImageInput | undefined> {
	const { width, height } = entry;
	if (width === null || height === null || width <= 0 || height <= 0) return undefined;
	if (entry.stableKey !== createImageStableKey({ ownerStableKey, imageType: entry.imageType, sourceHash: entry.sourceHash })) {
		return undefined;
	}

	const localPath = normalizePath(resolve(entry.localPath));
	if (!isSubpath(localPath, resolve(serverConfig.paths.images))) return undefined;

	try {
		const stats = await getFileStats(localPath);
		if (!stats?.isFile() || stats.size === 0 || stats.size !== entry.fileSize) return undefined;
		if (stats.size > serverConfig.images.maxUploadBytes) return undefined;

		const bytes = Buffer.from(await file(localPath).arrayBuffer());
		if (createHash("sha256").update(bytes).digest("hex") !== entry.sourceHash) return undefined;

		return {
			localPath,
			contentType: entry.contentType,
			width,
			height,
			fileSize: stats.size,
			sourceHash: entry.sourceHash,
			stableKey: entry.stableKey,
		};
	} catch {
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
export async function findAdoptableImage(ownerStableKey: string, imageType: string): Promise<PersistedImageInput | undefined> {
	const manifest = await readImageManifest(serverConfig.paths.images, ownerStableKey);
	if (!manifest || manifest.ownerStableKey !== ownerStableKey) return undefined;

	for (let index = manifest.entries.length - 1; index >= 0; index--) {
		const entry = manifest.entries[index];
		if (!entry || entry.imageType !== imageType) continue;

		const candidate = await toAdoptableImage(ownerStableKey, entry);
		if (!candidate) continue;

		const rows = await imageRepository.findImageAdoptionRows(candidate.stableKey, candidate.localPath);
		if (isConflicting(rows, candidate)) continue;

		return candidate;
	}

	return undefined;
}

/**
 * Registers `images` rows for blobs described by an owner's manifest. In a dry
 * run `adopted` means "eligible": no row is written. Each entry reports its own
 * stable code so an admin run can tell a bad blob from a row owned by someone else.
 */
export async function adoptImagesForOwner({
	ownerStableKey,
	dryRun = false,
}: {
	ownerStableKey: string;
	dryRun?: boolean | undefined;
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

	for (const entry of manifest.entries) {
		const candidate = await toAdoptableImage(ownerStableKey, entry);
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

/** Walks every manifest under the images root and adopts its entries, or reports what would be adopted. */
export async function scanImagesForAdoption({
	dryRun = false,
	ownerStableKey,
}: {
	dryRun?: boolean | undefined;
	ownerStableKey?: string | undefined;
} = {}): Promise<ImageAdoptionScanResult> {
	const scan: ImageAdoptionScanResult = { dryRun, scannedOwners: 0, results: [], totals: emptyCounts() };

	for (const { path, manifest } of await listImageManifests(serverConfig.paths.images)) {
		if (!manifest) {
			scan.results.push(emptyResult(basename(path, ".json"), dryRun, "invalid"));
			continue;
		}
		if (ownerStableKey && manifest.ownerStableKey !== ownerStableKey) continue;

		scan.results.push(await adoptImagesForOwner({ ownerStableKey: manifest.ownerStableKey, dryRun }));
	}

	for (const result of scan.results) {
		scan.scannedOwners++;
		for (const code of ADOPTION_CODES) scan.totals[code] += result.counts[code];
	}

	return scan;
}
