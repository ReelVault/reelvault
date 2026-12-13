import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { file } from "bun";
import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { subtitlesRepository } from "@/repositories/subtitles/subtitles.repository";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";
import { getFileStats, writeFileIfChanged } from "@/utils/filesystem/file.utils";
import { normalizePath } from "@/utils/filesystem/path.utils";
import { createLogger } from "@/utils/logging/logger.utils";

export const SUBTITLE_UPLOAD_ROOT = "by-upload";
const UPLOAD_MANIFEST_VERSION = 1;
const MANIFEST_PREFIX = "upload-manifest-";
const MANIFEST_SUFFIX = ".json";
const HASH_PATTERN = /^[0-9a-f]{64}$/;

const adoptionLog = createLogger("SubtitleUploadAdoptionService");

export interface SubtitleUploadIdentity {
	readonly filePath: string;
	readonly language: string;
	readonly label: string | null;
	readonly format: string;
}

export interface SubtitleUploadManifest extends SubtitleUploadIdentity {
	readonly version: 1;
	readonly pathKey: string;
	readonly fileName: string;
	readonly contentHash: string;
	readonly size: number;
	readonly subtitleId: string;
}

export type SubtitleUploadCode =
	| "subtitle_upload.adopted"
	| "subtitle_upload.already_present"
	| "subtitle_upload.dry_run"
	| "subtitle_upload.conflict"
	| "subtitle_upload.media_missing"
	| "subtitle_upload.file_missing"
	| "subtitle_upload.content_mismatch"
	| "subtitle_upload.invalid_manifest"
	| "subtitle_upload.failed";

/** Identity of the video and the track, independent of the database ids. */
export function computeSubtitleUploadKey(identity: SubtitleUploadIdentity): string {
	const hash = createHash("sha256");
	hash.update(normalizePath(resolve(identity.filePath)));
	hash.update("\0");
	hash.update(identity.language);
	hash.update("\0");
	hash.update(identity.label ?? "");
	hash.update("\0");
	hash.update(identity.format);

	return hash.digest("hex");
}

export function resolveSubtitleUploadDirectory(identity: SubtitleUploadIdentity): string {
	const pathKey = computeSubtitleUploadKey(identity);

	return join(serverConfig.paths.subtitles, SUBTITLE_UPLOAD_ROOT, pathKey.slice(0, 2), pathKey);
}

export function uploadManifestName(subtitleId: string): string {
	return `${MANIFEST_PREFIX}${subtitleId}${MANIFEST_SUFFIX}`;
}

/** One manifest per upload: two tracks with the same identity never overwrite each other's record. */
export async function writeSubtitleUploadManifest(directory: string, manifest: SubtitleUploadManifest): Promise<void> {
	const manifestPath = join(directory, uploadManifestName(manifest.subtitleId));
	await writeFileIfChanged(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { durable: true });
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

/** Reads an untrusted on-disk manifest; anything malformed or misplaced is treated as unusable. */
export function parseSubtitleUploadManifest(raw: string): SubtitleUploadManifest | undefined {
	let decoded: unknown;
	try {
		decoded = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!isRecord(decoded) || decoded.version !== UPLOAD_MANIFEST_VERSION) return undefined;
	if (!(isText(decoded.pathKey) && HASH_PATTERN.test(decoded.pathKey))) return undefined;
	if (!(isText(decoded.filePath) && isText(decoded.language) && isText(decoded.format))) return undefined;
	if (decoded.label !== null && typeof decoded.label !== "string") return undefined;
	if (
		!isText(decoded.fileName) ||
		basename(decoded.fileName) !== decoded.fileName ||
		decoded.fileName === "." ||
		decoded.fileName === ".."
	) {
		return undefined;
	}
	if (!isText(decoded.subtitleId)) return undefined;
	if (typeof decoded.contentHash !== "string" || !HASH_PATTERN.test(decoded.contentHash)) return undefined;
	if (typeof decoded.size !== "number" || !Number.isInteger(decoded.size) || decoded.size < 0) return undefined;

	return {
		version: UPLOAD_MANIFEST_VERSION,
		pathKey: decoded.pathKey,
		filePath: decoded.filePath,
		language: decoded.language,
		label: decoded.label,
		format: decoded.format,
		fileName: decoded.fileName,
		contentHash: decoded.contentHash,
		size: decoded.size,
		subtitleId: decoded.subtitleId,
	};
}

interface UploadManifestEntry {
	readonly directory: string;
	readonly manifestPath: string;
	readonly subtitleId: string;
	readonly manifest: SubtitleUploadManifest | null;
}

interface UploadManifestCandidate {
	readonly directory: string;
	readonly candidateName: string;
}

/** Every manifest under `by-upload/<bucket>/<key>`, with malformed ones kept for the orphan report. */
export async function scanUploadManifests(): Promise<UploadManifestEntry[]> {
	const root = join(serverConfig.paths.subtitles, SUBTITLE_UPLOAD_ROOT);
	const ioConcurrency = systemResourcesService.getIoConcurrency();
	const buckets = await readdir(root, { withFileTypes: true }).catch(() => []);
	const keyDirectories = await mapConcurrent(
		buckets.filter((bucket) => bucket.isDirectory()),
		ioConcurrency,
		async (bucket) => {
			const keys = await readdir(join(root, bucket.name), { withFileTypes: true }).catch(() => []);

			return keys.flatMap((key) =>
				key.isDirectory() && HASH_PATTERN.test(key.name) && key.name.startsWith(bucket.name) ? [join(root, bucket.name, key.name)] : [],
			);
		},
	);
	const candidates = await mapConcurrent(keyDirectories.flat(), ioConcurrency, async (directory) => {
		const files = await readdir(directory, { withFileTypes: true }).catch(() => []);

		return files.flatMap((candidate) =>
			candidate.isFile() && candidate.name.startsWith(MANIFEST_PREFIX) && candidate.name.endsWith(MANIFEST_SUFFIX)
				? [{ directory, candidateName: candidate.name } satisfies UploadManifestCandidate]
				: [],
		);
	});
	const entries = await mapConcurrent(candidates.flat(), ioConcurrency, async (candidate) => {
		const manifestPath = join(candidate.directory, candidate.candidateName);
		const subtitleId = candidate.candidateName.slice(MANIFEST_PREFIX.length, -MANIFEST_SUFFIX.length);
		const manifest = await file(manifestPath)
			.text()
			.then((raw) => parseSubtitleUploadManifest(raw) ?? null)
			.catch(() => null);

		return { directory: candidate.directory, manifestPath, subtitleId, manifest };
	});

	return entries.toSorted((left, right) => left.manifestPath.localeCompare(right.manifestPath));
}

function manifestUsable(entry: UploadManifestEntry): boolean {
	const manifest = entry.manifest;
	if (!manifest || manifest.subtitleId !== entry.subtitleId) return false;
	if (manifest.pathKey !== basename(entry.directory)) return false;
	if (normalizePath(resolve(manifest.filePath)) !== manifest.filePath) return false;

	return (
		computeSubtitleUploadKey({
			filePath: manifest.filePath,
			language: manifest.language,
			label: manifest.label,
			format: manifest.format,
		}) === manifest.pathKey
	);
}

type FileCheck = "ok" | "file_missing" | "content_mismatch";

async function checkStoredFile(path: string, manifest: SubtitleUploadManifest): Promise<FileCheck> {
	const stats = await getFileStats(path);
	if (!stats) return "file_missing";
	if (!stats.isFile()) return "file_missing";
	if (stats.size !== manifest.size) return "content_mismatch";
	const bytes = Buffer.from(await Bun.file(path).arrayBuffer());

	return createHash("sha256").update(bytes).digest("hex") === manifest.contentHash ? "ok" : "content_mismatch";
}

interface ExistingRow {
	readonly mediaFileId: string;
	readonly filePath: string | null;
	readonly language: string;
	readonly label: string | null;
	readonly format: string;
	readonly type: string;
}

function rowMatches(row: ExistingRow, manifest: SubtitleUploadManifest, storedPath: string, mediaFileId: string): boolean {
	return (
		row.mediaFileId === mediaFileId &&
		row.filePath === storedPath &&
		row.language === manifest.language &&
		row.label === manifest.label &&
		row.format === manifest.format &&
		row.type === "external"
	);
}

export interface SubtitleUploadInspection {
	readonly subtitleId: string;
	readonly filePath: string;
	readonly mediaFileId: string | undefined;
	readonly storedPath: string | undefined;
	readonly manifest: SubtitleUploadManifest | null;
	readonly status: "adoptable" | "skipped" | "conflict" | "failed";
	readonly code: SubtitleUploadCode;
}

async function inspectEntry(entry: UploadManifestEntry, occupiedPaths: ReadonlySet<string>): Promise<SubtitleUploadInspection> {
	const failed = (code: SubtitleUploadCode): SubtitleUploadInspection => ({
		subtitleId: entry.subtitleId,
		filePath: entry.manifest?.filePath ?? "",
		mediaFileId: undefined,
		storedPath: undefined,
		manifest: entry.manifest,
		status: "failed",
		code,
	});
	if (!manifestUsable(entry)) return failed("subtitle_upload.invalid_manifest");

	const manifest = entry.manifest;
	if (!manifest) return failed("subtitle_upload.invalid_manifest");
	const storedPath = join(entry.directory, manifest.fileName);
	const [media, fileCheck, existing] = await Promise.all([
		mediaRepository.findIdByFilePath(manifest.filePath),
		checkStoredFile(storedPath, manifest),
		subtitlesRepository.findByPrimaryId({ primaryId: manifest.subtitleId }),
	]);
	if (!media) return failed("subtitle_upload.media_missing");
	if (fileCheck === "file_missing") return failed("subtitle_upload.file_missing");
	if (fileCheck === "content_mismatch") return failed("subtitle_upload.content_mismatch");

	const mediaFileId = media.id;
	const adoptedFields = { subtitleId: manifest.subtitleId, filePath: manifest.filePath, mediaFileId, storedPath, manifest };
	if (existing) {
		return rowMatches(existing, manifest, storedPath, mediaFileId)
			? { ...adoptedFields, status: "skipped", code: "subtitle_upload.already_present" }
			: { ...adoptedFields, status: "conflict", code: "subtitle_upload.conflict" };
	}

	const identityOwner = await subtitlesRepository.findExternalByMediaFileAndLanguage({ mediaFileId, language: manifest.language });
	if (identityOwner || occupiedPaths.has(storedPath)) {
		return { ...adoptedFields, status: "conflict", code: "subtitle_upload.conflict" };
	}

	return { ...adoptedFields, status: "adoptable", code: "subtitle_upload.adopted" };
}

/** Inspects every manifest without writing; adoption and the admin report share this classification. */
export async function inspectSubtitleUploads(): Promise<SubtitleUploadInspection[]> {
	const [entries, occupiedPaths] = await Promise.all([scanUploadManifests(), subtitlesRepository.findAllFilePaths()]);

	return await mapConcurrent(entries, systemResourcesService.getIoConcurrency(), async (entry) => {
		try {
			return await inspectEntry(entry, occupiedPaths);
		} catch (error) {
			adoptionLog.error("Could not inspect an uploaded subtitle manifest", error, { manifestPath: entry.manifestPath });

			return {
				subtitleId: entry.subtitleId,
				filePath: entry.manifest?.filePath ?? "",
				mediaFileId: undefined,
				storedPath: undefined,
				manifest: entry.manifest,
				status: "failed" as const,
				code: "subtitle_upload.failed" as const,
			};
		}
	});
}

export interface SubtitleUploadItemResult {
	readonly subtitleId: string;
	readonly filePath: string;
	readonly status: "adopted" | "skipped" | "conflict" | "failed";
	readonly code: SubtitleUploadCode;
}

export interface SubtitleUploadAdoptionResult {
	readonly dryRun: boolean;
	readonly items: SubtitleUploadItemResult[];
}

function toItemStatus(status: SubtitleUploadInspection["status"]): SubtitleUploadItemResult["status"] {
	return status === "adoptable" ? "skipped" : status;
}

export interface AdoptSubtitleUploadsOptions {
	readonly dryRun?: boolean | undefined;
}

/** Recreates rows for uploaded files left by a fresh database; a dry run writes nothing. */
export async function adoptUploadedSubtitles(options: AdoptSubtitleUploadsOptions = {}): Promise<SubtitleUploadAdoptionResult> {
	const dryRun = options.dryRun === true;
	const inspections = await inspectSubtitleUploads();
	const items: SubtitleUploadItemResult[] = [];
	let changed = false;

	for (const inspection of inspections) {
		const { subtitleId, filePath, status, code } = inspection;
		if (status !== "adoptable" || dryRun) {
			items.push({
				subtitleId,
				filePath,
				status: toItemStatus(status),
				code: status === "adoptable" ? "subtitle_upload.dry_run" : code,
			});
			continue;
		}

		const { manifest, mediaFileId, storedPath } = inspection;
		if (!(manifest && mediaFileId && storedPath)) {
			items.push({ subtitleId, filePath, status: "failed", code: "subtitle_upload.failed" });
			continue;
		}
		try {
			const inserted = await subtitlesRepository.insertReturning({
				values: {
					id: subtitleId,
					mediaFileId,
					language: manifest.language,
					label: manifest.label,
					format: manifest.format,
					type: "external",
					filePath: storedPath,
				},
				onConflict: "none",
			});
			if (inserted.length !== 1) {
				items.push({ subtitleId, filePath, status: "conflict", code: "subtitle_upload.conflict" });
				continue;
			}
			changed = true;
			adoptionLog.info("Adopted an uploaded subtitle", { subtitleId, mediaFileId, filePath });
			items.push({ subtitleId, filePath, status: "adopted", code: "subtitle_upload.adopted" });
		} catch (error) {
			adoptionLog.error("Could not adopt an uploaded subtitle", error, { subtitleId, filePath });
			items.push({ subtitleId, filePath, status: "failed", code: "subtitle_upload.failed" });
		}
	}

	if (changed) invalidateResponseBodies();

	return { dryRun, items };
}

export interface SubtitleUploadReport {
	readonly manifests: number;
	readonly adoptable: number;
	readonly alreadyPresent: number;
	readonly orphans: number;
	readonly conflicts: number;
	readonly items: SubtitleUploadItemResult[];
}

function isOrphan(code: SubtitleUploadCode): boolean {
	return (
		code === "subtitle_upload.media_missing" ||
		code === "subtitle_upload.file_missing" ||
		code === "subtitle_upload.content_mismatch" ||
		code === "subtitle_upload.invalid_manifest"
	);
}

/** Lists uploaded tracks that can be adopted and those whose video or bytes went missing. */
export async function reportSubtitleUploads(): Promise<SubtitleUploadReport> {
	const inspections = await inspectSubtitleUploads();
	const items: SubtitleUploadItemResult[] = [];
	let adoptable = 0;
	let alreadyPresent = 0;
	let orphans = 0;
	let conflicts = 0;
	for (const inspection of inspections) {
		items.push({
			subtitleId: inspection.subtitleId,
			filePath: inspection.filePath,
			status: toItemStatus(inspection.status),
			code: inspection.code,
		});
		if (inspection.status === "adoptable") adoptable++;
		else if (inspection.code === "subtitle_upload.already_present") alreadyPresent++;
		else if (inspection.status === "conflict") conflicts++;
		else if (isOrphan(inspection.code)) orphans++;
	}

	return { manifests: inspections.length, adoptable, alreadyPresent, orphans, conflicts, items };
}
