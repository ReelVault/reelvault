import { resolve } from "node:path";
import { parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { isDownloadQuality } from "@/modules/downloads/download-quality.utils";
import {
	computeDownloadPathKey,
	type DownloadManifest,
	listDownloadManifestDirectories,
	readDownloadManifest,
} from "@/modules/downloads/download-storage.utils";
import { downloadsRepository } from "@/repositories/downloads.repository";
import { mediaRepository } from "@/repositories/media-files.repository";
import { getFileStats } from "@/utils/file.utils";
import { normalizePath } from "@/utils/path.utils";

export type DownloadAdoptionStatus = "adopted" | "skipped" | "conflict" | "failed" | "needs-profile";

/** Stable codes for the per-artifact report; the message is never part of the contract. */
export const DOWNLOAD_ADOPTION_CODES = {
	adopted: "downloads.adoption.adopted",
	invalidManifest: "downloads.adoption.invalid_manifest",
	unknownQuality: "downloads.adoption.quality_unknown",
	sourceMissing: "downloads.adoption.source_missing",
	sourceChanged: "downloads.adoption.source_changed",
	mp4Missing: "downloads.adoption.mp4_missing",
	conflict: "downloads.adoption.conflict",
	needsProfile: "downloads.adoption.needs_profile",
	failed: "downloads.adoption.failed",
} as const;

export interface DownloadAdoptionItem {
	readonly status: DownloadAdoptionStatus;
	readonly code: string;
	readonly directory: string;
	readonly filePath: string;
	readonly pathKey: string;
	readonly quality: string;
	readonly fileName: string;
	readonly mediaFileId?: string | undefined;
	readonly downloadId?: string | undefined;
}

export interface DownloadAdoptionResult {
	readonly dryRun: boolean;
	readonly profileId: string | null;
	readonly totals: Readonly<Record<DownloadAdoptionStatus, number>>;
	readonly items: DownloadAdoptionItem[];
}

export interface AdoptDownloadsOptions {
	/** No file or row is written; this is the default for every caller. */
	readonly dryRun?: boolean | undefined;
	/** Explicit owner for any row the adoption creates. */
	readonly profileId?: string | undefined;
}

interface AdoptionItemExtras {
	readonly mediaFileId?: string | undefined;
	readonly downloadId?: string | undefined;
}

function adoptionItem(
	status: DownloadAdoptionStatus,
	code: string,
	directory: string,
	manifest?: DownloadManifest,
	extras: AdoptionItemExtras = {},
): DownloadAdoptionItem {
	return {
		status,
		code,
		directory,
		filePath: manifest?.filePath ?? "",
		pathKey: manifest?.pathKey ?? "",
		quality: manifest?.quality ?? "",
		fileName: manifest?.fileName ?? "",
		...extras,
	};
}

/** A source that changed size or mtime since the artifact was made must not inherit it. */
function sourceMatches(manifest: DownloadManifest, media: { size: number | null; sourceMtimeMs: number | null }): boolean {
	if (manifest.sourceSize !== null && media.size !== null && manifest.sourceSize !== media.size) return false;
	if (manifest.sourceMtimeMs !== null && media.sourceMtimeMs !== null && manifest.sourceMtimeMs !== media.sourceMtimeMs) return false;

	return true;
}

async function adoptOne(directory: string, options: AdoptDownloadsOptions, dryRun: boolean): Promise<DownloadAdoptionItem> {
	const manifest = await readDownloadManifest(directory);
	if (!manifest) return adoptionItem("skipped", DOWNLOAD_ADOPTION_CODES.invalidManifest, directory);
	if (!isDownloadQuality(manifest.quality)) {
		return adoptionItem("skipped", DOWNLOAD_ADOPTION_CODES.unknownQuality, directory, manifest);
	}

	const media = await mediaRepository.findByFilePath({
		filePath: normalizePath(resolve(manifest.filePath)),
		fields: parseFields({ fields: "id,filePath,size,sourceMtimeMs" }),
	});
	if (!media) return adoptionItem("skipped", DOWNLOAD_ADOPTION_CODES.sourceMissing, directory, manifest);
	if (computeDownloadPathKey(media.filePath, manifest.quality) !== manifest.pathKey || !sourceMatches(manifest, media)) {
		return adoptionItem("skipped", DOWNLOAD_ADOPTION_CODES.sourceChanged, directory, manifest);
	}

	const artifact = await getFileStats(resolve(directory, manifest.fileName));
	if (!artifact?.isFile() || artifact.size === 0) {
		return adoptionItem("skipped", DOWNLOAD_ADOPTION_CODES.mp4Missing, directory, manifest);
	}

	const profileId = options.profileId?.trim();
	if (!profileId) return adoptionItem("needs-profile", DOWNLOAD_ADOPTION_CODES.needsProfile, directory, manifest);

	const owned = await downloadsRepository.findByProfile(profileId);
	if (owned.some((row) => row.mediaFileId === media.id && row.quality === manifest.quality)) {
		return adoptionItem("conflict", DOWNLOAD_ADOPTION_CODES.conflict, directory, manifest, { mediaFileId: media.id });
	}
	if (dryRun) return adoptionItem("adopted", DOWNLOAD_ADOPTION_CODES.adopted, directory, manifest, { mediaFileId: media.id });

	try {
		const row = await downloadsRepository.insert({ profileId, mediaFileId: media.id, quality: manifest.quality });
		await downloadsRepository.update(row.id, {
			status: "completed",
			progressPercent: 100,
			sizeBytes: artifact.size,
			fileName: manifest.fileName,
		});

		return adoptionItem("adopted", DOWNLOAD_ADOPTION_CODES.adopted, directory, manifest, {
			mediaFileId: media.id,
			downloadId: row.id,
		});
	} catch {
		return adoptionItem("failed", DOWNLOAD_ADOPTION_CODES.failed, directory, manifest, { mediaFileId: media.id });
	}
}

/**
 * Rebuilds completed download rows from manifests left on disk by an earlier
 * database. Only an explicit profile id may own the new rows; a dry run reports
 * what would happen without writing a file or a row.
 */
export async function adoptDownloads(options: AdoptDownloadsOptions = {}): Promise<DownloadAdoptionResult> {
	const dryRun = options.dryRun ?? true;
	const items: DownloadAdoptionItem[] = [];
	for (const directory of await listDownloadManifestDirectories()) {
		items.push(await adoptOne(directory, options, dryRun));
	}

	const totals: Record<DownloadAdoptionStatus, number> = { adopted: 0, skipped: 0, conflict: 0, failed: 0, "needs-profile": 0 };
	for (const item of items) totals[item.status]++;

	const profileId = options.profileId?.trim() ?? "";
	return { dryRun, profileId: profileId === "" ? null : profileId, totals, items };
}
