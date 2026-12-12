import { resolve } from "node:path";
import { systemResourcesService } from "@/config/system-resources.service";
import type { DownloadQuality } from "@/integrations/drizzle-orm/constants/downloads.constants";
import { isDownloadQuality } from "@/modules/downloads/download-quality.utils";
import {
	computeDownloadPathKey,
	type DownloadManifest,
	downloadManifestMatchesSource,
	listDownloadManifestDirectories,
	readDownloadManifest,
} from "@/modules/downloads/download-storage.utils";
import { downloadsRepository } from "@/repositories/downloads/downloads.repository";
import { type MediaFileAdoptionSource, mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { unique } from "@/utils/array/array.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { getFileStats } from "@/utils/filesystem/file.utils";
import { normalizePath } from "@/utils/filesystem/path.utils";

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

interface PendingAdoption {
	readonly directory: string;
	readonly manifest: DownloadManifest;
	readonly quality: DownloadQuality;
	readonly media: MediaFileAdoptionSource;
	artifactSize: number;
}

type PlannedAdoption =
	| { readonly kind: "final"; readonly item: DownloadAdoptionItem }
	| { readonly kind: "pending"; readonly pending: PendingAdoption };

function pendingAdoptions(planned: readonly PlannedAdoption[]): PendingAdoption[] {
	return planned.flatMap((entry) => (entry.kind === "pending" ? [entry.pending] : []));
}

/** Reads every manifest at bounded file concurrency; results keep directory order. */
async function readManifests(directories: readonly string[]): Promise<Array<DownloadManifest | undefined>> {
	return await mapConcurrent(directories, systemResourcesService.getIoConcurrency(), (directory) => readDownloadManifest(directory));
}

/** Classifies each manifest against its batched media row, before any artifact or profile work. */
function planAdoptions(
	directories: readonly string[],
	manifests: Array<DownloadManifest | undefined>,
	mediaByPath: ReadonlyMap<string, MediaFileAdoptionSource>,
): PlannedAdoption[] {
	const planned: PlannedAdoption[] = [];
	for (const [index, directory] of directories.entries()) {
		const manifest = manifests[index];
		if (!manifest) {
			planned.push({ kind: "final", item: adoptionItem("skipped", DOWNLOAD_ADOPTION_CODES.invalidManifest, directory) });
			continue;
		}
		if (!isDownloadQuality(manifest.quality)) {
			planned.push({ kind: "final", item: adoptionItem("skipped", DOWNLOAD_ADOPTION_CODES.unknownQuality, directory, manifest) });
			continue;
		}
		const quality: DownloadQuality = manifest.quality;
		const media = mediaByPath.get(normalizePath(resolve(manifest.filePath)));
		if (!media) {
			planned.push({ kind: "final", item: adoptionItem("skipped", DOWNLOAD_ADOPTION_CODES.sourceMissing, directory, manifest) });
			continue;
		}
		if (computeDownloadPathKey(media.filePath, manifest.quality) !== manifest.pathKey || !downloadManifestMatchesSource(manifest, media)) {
			planned.push({ kind: "final", item: adoptionItem("skipped", DOWNLOAD_ADOPTION_CODES.sourceChanged, directory, manifest) });
			continue;
		}
		planned.push({ kind: "pending", pending: { directory, manifest, quality, media, artifactSize: 0 } });
	}

	return planned;
}

/** Stamps each pending artifact's size at bounded concurrency; a missing or empty MP4 settles its item here. */
async function statArtifacts(planned: PlannedAdoption[]): Promise<void> {
	await mapConcurrent(pendingAdoptions(planned), systemResourcesService.getIoConcurrency(), async (candidate) => {
		const artifact = await getFileStats(resolve(candidate.directory, candidate.manifest.fileName));
		candidate.artifactSize = artifact?.isFile() ? artifact.size : 0;
	});
	for (let index = 0; index < planned.length; index++) {
		const entry = planned[index];
		if (entry?.kind === "pending" && entry.pending.artifactSize === 0) {
			planned[index] = {
				kind: "final",
				item: adoptionItem("skipped", DOWNLOAD_ADOPTION_CODES.mp4Missing, entry.pending.directory, entry.pending.manifest),
			};
		}
	}
}

/** The qualities the profile already owns per candidate media file, loaded once for the whole batch. */
async function loadOwnedQualities(profileId: string, planned: readonly PlannedAdoption[]): Promise<Map<string, Set<DownloadQuality>>> {
	const pending = pendingAdoptions(planned);
	const pairs = await downloadsRepository.findExistingQualityPairsByProfileAndMedia(
		profileId,
		unique(pending.map((candidate) => candidate.media.id)),
	);
	const owned = new Map<string, Set<DownloadQuality>>();
	for (const pair of pairs) {
		const qualities = owned.get(pair.mediaFileId) ?? new Set<DownloadQuality>();
		qualities.add(pair.quality);
		owned.set(pair.mediaFileId, qualities);
	}

	return owned;
}

/** Settles one pending item in directory order; an applied adoption joins the owned set its successors check. */
async function adoptPending(
	candidate: PendingAdoption,
	owned: Map<string, Set<DownloadQuality>>,
	profileId: string,
	dryRun: boolean,
): Promise<DownloadAdoptionItem> {
	const { manifest, media, quality } = candidate;
	if (!profileId) return adoptionItem("needs-profile", DOWNLOAD_ADOPTION_CODES.needsProfile, candidate.directory, manifest);
	if (owned.get(media.id)?.has(quality)) {
		return adoptionItem("conflict", DOWNLOAD_ADOPTION_CODES.conflict, candidate.directory, manifest, { mediaFileId: media.id });
	}
	if (dryRun) return adoptionItem("adopted", DOWNLOAD_ADOPTION_CODES.adopted, candidate.directory, manifest, { mediaFileId: media.id });

	try {
		const row = await downloadsRepository.insert({
			profileId,
			mediaFileId: media.id,
			quality,
			status: "completed",
			progressPercent: 100,
			sizeBytes: candidate.artifactSize,
			fileName: manifest.fileName,
		});
		const ownedQualities = owned.get(media.id);
		if (ownedQualities) {
			ownedQualities.add(quality);
		} else {
			owned.set(media.id, new Set([quality]));
		}

		return adoptionItem("adopted", DOWNLOAD_ADOPTION_CODES.adopted, candidate.directory, manifest, {
			mediaFileId: media.id,
			downloadId: row.id,
		});
	} catch {
		return adoptionItem("failed", DOWNLOAD_ADOPTION_CODES.failed, candidate.directory, manifest, { mediaFileId: media.id });
	}
}

/**
 * Rebuilds completed download rows from manifests left on disk by an earlier
 * database. Only an explicit profile id may own the new rows; a dry run reports
 * what would happen without writing a file or a row.
 *
 * The file reads (manifests, then artifact stats) run at bounded concurrency
 * in directory order; the media and owned lookups are one batched read each
 * per chunk, and the writes stay sequential in directory order, so a second
 * artifact for a pair adopted earlier in the batch still reports a conflict.
 */
export async function adoptDownloads(options: AdoptDownloadsOptions = {}): Promise<DownloadAdoptionResult> {
	const dryRun = options.dryRun ?? true;
	const directories = await listDownloadManifestDirectories();
	const manifests = await readManifests(directories);
	const sourcePaths = unique(
		manifests.flatMap((manifest) => (manifest && isDownloadQuality(manifest.quality) ? [normalizePath(resolve(manifest.filePath))] : [])),
	);
	const mediaByPath = await mediaRepository.findByFilePaths(sourcePaths);
	const planned = planAdoptions(directories, manifests, mediaByPath);
	await statArtifacts(planned);
	const profileId = options.profileId?.trim() ?? "";
	let owned = new Map<string, Set<DownloadQuality>>();
	if (profileId) {
		owned = await loadOwnedQualities(profileId, planned);
	}

	const items: DownloadAdoptionItem[] = [];
	for (const entry of planned) {
		if (entry.kind === "final") {
			items.push(entry.item);
		} else {
			items.push(await adoptPending(entry.pending, owned, profileId, dryRun));
		}
	}

	const totals: Record<DownloadAdoptionStatus, number> = { adopted: 0, skipped: 0, conflict: 0, failed: 0, "needs-profile": 0 };
	for (const item of items) totals[item.status]++;

	return { dryRun, profileId: profileId === "" ? null : profileId, totals, items };
}
