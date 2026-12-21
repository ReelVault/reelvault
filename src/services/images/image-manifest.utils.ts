import { dirname, join, resolve } from "node:path";

import { file } from "bun";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import type { PersistedImageInput } from "@/repositories/images/images.repository";
import { KeyedMutex } from "@/utils/async/concurrency.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { createHash } from "@/utils/crypto/crypto.utils";
import { createDirectory, listDirectoryEntries } from "@/utils/filesystem/directory.utils";
import { getFileStats, writeFileAtomic, writeFileIfChanged } from "@/utils/filesystem/file.utils";
import { normalizePath } from "@/utils/filesystem/path.utils";
import { isRecord } from "@/utils/types/type.utils";

export const IMAGE_MANIFEST_VERSION = 1;
export const IMAGE_MANIFEST_DIR = ".manifests";
export const IMAGE_MANIFEST_MAX_BYTES = 1024 * 1024;
/** One owner's artwork slots are few; a corrupt or runaway manifest must not grow without bound. */
export const MAX_IMAGE_MANIFEST_ENTRIES = 200;

/** One persisted artwork, named by the owner and type that produced it. */
export interface ImageManifestEntry {
	readonly imageType: string;
	readonly stableKey: string;
	readonly sourceHash: string;
	readonly localPath: string;
	readonly contentType: string;
	readonly width: number | null;
	readonly height: number | null;
	readonly fileSize: number;
}

/** Written beside the artwork so a fresh database can adopt it without a download. */
export interface ImageManifest {
	readonly version: 1;
	readonly ownerStableKey: string;
	readonly entries: readonly ImageManifestEntry[];
}

/** The owner key is hashed: it is user-derived text and must never become a path segment. */
export function resolveImageManifestPath(root: string, ownerStableKey: string): string {
	const ownerHash = createHash("sha256").update(ownerStableKey).digest("hex");

	return join(root, IMAGE_MANIFEST_DIR, `${ownerHash}.json`);
}

export function serializeImageManifest(manifest: ImageManifest): string {
	return `${JSON.stringify(manifest, null, 2)}\n`;
}

function isText(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function isDimension(value: unknown): value is number | null {
	return value === null || (typeof value === "number" && Number.isInteger(value) && value > 0);
}

/** Reads an untrusted on-disk manifest; anything malformed is treated as absent. */
export function parseImageManifest(raw: string): ImageManifest | undefined {
	let decoded: unknown;
	try {
		decoded = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!isRecord(decoded) || decoded.version !== IMAGE_MANIFEST_VERSION || !isText(decoded.ownerStableKey)) return undefined;
	if (!Array.isArray(decoded.entries)) return undefined;

	const entries: ImageManifestEntry[] = [];
	for (const value of decoded.entries.slice(-MAX_IMAGE_MANIFEST_ENTRIES)) {
		if (!isRecord(value)) return undefined;
		if (
			!(
				isText(value.imageType) &&
				isText(value.stableKey) &&
				isText(value.sourceHash) &&
				isText(value.localPath) &&
				isText(value.contentType) &&
				isDimension(value.width) &&
				isDimension(value.height)
			) ||
			typeof value.fileSize !== "number" ||
			!Number.isFinite(value.fileSize) ||
			value.fileSize < 0
		) {
			return undefined;
		}
		entries.push({
			imageType: value.imageType,
			stableKey: value.stableKey,
			sourceHash: value.sourceHash,
			localPath: value.localPath,
			contentType: value.contentType,
			width: value.width,
			height: value.height,
			fileSize: value.fileSize,
		});
	}

	return { version: IMAGE_MANIFEST_VERSION, ownerStableKey: decoded.ownerStableKey, entries };
}

interface ImageManifestSource {
	readonly manifest: ImageManifest;
	readonly raw: string;
}

/** One stat and one text read; the raw bytes stay available for the caller's unchanged-bytes check. */
async function readImageManifestSourceAt(manifestPath: string): Promise<ImageManifestSource | undefined> {
	try {
		const stats = await getFileStats(manifestPath);
		if (!stats?.isFile() || stats.size > IMAGE_MANIFEST_MAX_BYTES) return undefined;

		const raw = await file(manifestPath).text();
		const manifest = parseImageManifest(raw);

		return manifest ? { manifest, raw } : undefined;
	} catch {
		return undefined;
	}
}

export async function readImageManifestAt(manifestPath: string): Promise<ImageManifest | undefined> {
	return (await readImageManifestSourceAt(manifestPath))?.manifest;
}

export async function readImageManifest(root: string, ownerStableKey: string): Promise<ImageManifest | undefined> {
	return await readImageManifestAt(resolveImageManifestPath(root, ownerStableKey));
}

/**
 * Artwork for one owner (poster, backdrop, logo) is stored in parallel, and the
 * manifest update below is a read-merge-write. Serialise it per manifest path so
 * no writer merges against a snapshot that misses another writer's entry.
 */
const manifestWrites = new KeyedMutex();

/** Replaces the previous entry for the same image type and keeps the newest 200 entries. */
export async function writeImageManifest(root: string, manifest: ImageManifest): Promise<void> {
	const manifestPath = resolveImageManifestPath(root, manifest.ownerStableKey);
	await manifestWrites.runExclusive(manifestPath, async () => {
		const source = await readImageManifestSourceAt(manifestPath);
		const previous = source?.manifest;
		const entries = previous?.ownerStableKey === manifest.ownerStableKey ? [...previous.entries] : [];

		for (const entry of manifest.entries) {
			const index = entries.findIndex((candidate) => candidate.imageType === entry.imageType);
			if (index !== -1) entries.splice(index, 1);
			entries.push(entry);
		}

		const serialized = serializeImageManifest({ ...manifest, entries: entries.slice(-MAX_IMAGE_MANIFEST_ENTRIES) });
		// The merged bytes were just read and parsed; an unchanged manifest needs no second stat/read.
		if (serialized === source?.raw) return;

		// awaits: sequential — the directory must exist before the manifest is written
		await createDirectory(dirname(manifestPath));
		await writeFileAtomic(manifestPath, serialized, { durable: true });
	});
}

function toManifestEntry(imageType: string, image: PersistedImageInput): ImageManifestEntry {
	return {
		imageType,
		stableKey: image.stableKey,
		sourceHash: image.sourceHash,
		localPath: normalizePath(resolve(image.localPath)),
		contentType: image.contentType,
		width: image.width,
		height: image.height,
		fileSize: image.fileSize,
	};
}

/** Called after an artwork reaches its stable path; records everything adoption needs to recreate the row. */
export async function recordImageManifest(
	ownerStableKey: string,
	imageType: string,
	image: PersistedImageInput,
	root: string = serverConfig.paths.images,
): Promise<void> {
	await writeImageManifest(root, { version: IMAGE_MANIFEST_VERSION, ownerStableKey, entries: [toManifestEntry(imageType, image)] });
}

/**
 * Removes one failed upload's entry, leaving the owner's other artwork entries
 * untouched. Only the entry that still names the upload's `stableKey` goes: a
 * newer upload that took the same slot owns its own entry and stays recorded.
 * Returns whether the upload's entry was the one removed.
 */
export async function removeImageManifestEntry(
	ownerStableKey: string,
	imageType: string,
	stableKey: string,
	root: string = serverConfig.paths.images,
): Promise<boolean> {
	const manifestPath = resolveImageManifestPath(root, ownerStableKey);

	return await manifestWrites.runExclusive(manifestPath, async () => {
		const existing = await readImageManifestAt(manifestPath);
		if (!existing || existing.ownerStableKey !== ownerStableKey) return false;

		const entries = existing.entries.filter((entry) => !(entry.imageType === imageType && entry.stableKey === stableKey));
		if (entries.length === existing.entries.length) return false;

		// awaits: sequential — the directory must exist before the manifest is written
		await createDirectory(dirname(manifestPath));
		await writeFileIfChanged(manifestPath, serializeImageManifest({ ...existing, entries }), { durable: true });

		return true;
	});
}

/**
 * Collects the entries of one owner's artwork batch and writes each owner's
 * manifest once, at flush. Entries are recorded only after their blob reached
 * its stable path, so a flush never claims an image that was not written; a
 * batch lost before its flush left no database rows behind either (callers
 * defer those until after the flush), so the next sync rebuilds it by
 * preparing the artwork again. Merging still goes through
 * `writeImageManifest`, in record order, under the same per-path mutex.
 */
export class ImageManifestBatch {
	private readonly entriesByOwner = new Map<string, ImageManifestEntry[]>();
	private readonly root: string;

	constructor(root: string = serverConfig.paths.images) {
		this.root = root;
	}

	record(ownerStableKey: string, imageType: string, image: PersistedImageInput): void {
		const entries = this.entriesByOwner.get(ownerStableKey) ?? [];
		entries.push(toManifestEntry(imageType, image));
		this.entriesByOwner.set(ownerStableKey, entries);
	}

	async flush(): Promise<void> {
		while (this.entriesByOwner.size > 0) {
			const pending = [...this.entriesByOwner];
			this.entriesByOwner.clear();
			for (const [ownerStableKey, entries] of pending) {
				await writeImageManifest(this.root, { version: IMAGE_MANIFEST_VERSION, ownerStableKey, entries });
			}
		}
	}
}

export async function listImageManifests(root: string): Promise<Array<{ path: string; manifest: ImageManifest | undefined }>> {
	const directory = join(root, IMAGE_MANIFEST_DIR);
	const entries = await listDirectoryEntries(directory);
	if (!entries) return [];

	const manifestPaths = entries.filter((entry) => entry.isFile && entry.name.endsWith(".json")).map((entry) => join(directory, entry.name));
	const manifests = await mapConcurrent(manifestPaths, systemResourcesService.getIoConcurrency(), (path) => readImageManifestAt(path));

	return manifestPaths.map((path, index) => ({ path, manifest: manifests[index] }));
}

/** Every blob a parseable manifest names, before any hash verification. */
export async function listManifestProtectedPaths(root: string): Promise<Set<string>> {
	const protectedPaths = new Set<string>();
	for (const { manifest } of await listImageManifests(root)) {
		for (const entry of manifest?.entries ?? []) protectedPaths.add(normalizePath(resolve(entry.localPath)));
	}

	return protectedPaths;
}
