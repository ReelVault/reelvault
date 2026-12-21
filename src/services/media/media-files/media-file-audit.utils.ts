import type { CurationSuspect, MediaFileAuditReason } from "@reelvault/sdk/common";

import { systemSettingsStore } from "@/config/system-settings.store";
import { recognitionService } from "@/modules/recognition/recognition.service";
import { parseFileName } from "@/modules/recognition/utils/recognition.utils";
import { type DerivedFindingInput, scanFindingsRepository } from "@/repositories/libraries/scan-findings.repository";
import { type MediaFileAuditRow, mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { createLoopYielder } from "@/utils/async/event-loop.utils";
import { exceedsYearTolerance, extractYear } from "@/utils/media/media-match/normalize.utils";
import { rankCandidates } from "@/utils/media/media-match/ranking.utils";
import { isSequelMismatch, REVIEW_MATCH_SCORE } from "@/utils/media/media-match/score.matcher";

export interface MediaAuditRunOptions {
	/** Epoch seconds of the last completed audit; only rows touched since then are checked. */
	changedSinceSeconds?: number | null;
	/** Called once per page with the number of rows checked so far. */
	onPage?: ((checked: number) => Promise<void>) | undefined;
}

export interface MediaAuditRunResult {
	totalFilesChecked: number;
	suspectCount: number;
}

/** Work between hand-backs while auditing rows (the retention prune's slice). */
const AUDIT_SLICE_MS = 2;

/**
 * Checks audit rows in pages through one set-based projection and writes the
 * outcome to the curation queue: a suspect file becomes (or stays) an `audit`
 * finding, a checked file that looks right loses its finding. A full run then
 * drops the findings it did not reach again. Hands the loop back in slices
 * inside each page so the event loop is never starved.
 */
export async function runMediaFileAudit(options: MediaAuditRunOptions = {}): Promise<MediaAuditRunResult> {
	const runStartedAt = new Date();
	const changedSinceSeconds = options.changedSinceSeconds ?? null;
	const yieldLoop = createLoopYielder(AUDIT_SLICE_MS, { checkEvery: 100, primitive: "turn" });
	let checked = 0;
	let suspectCount = 0;
	const totalFilesChecked = await mediaRepository.scanAuditRows(async (rows) => {
		const suspects: DerivedFindingInput[] = [];
		const cleanIds: string[] = [];
		for (const row of rows) {
			const suspect = auditMediaFileRow(row);
			if (suspect) {
				suspects.push({
					libraryId: row.libraryId,
					filePath: row.filePath,
					fileName: row.fileName,
					reason: "suspect_match",
					mediaFileId: row.mediaFileId,
					detail: JSON.stringify(suspect),
				});
			} else {
				cleanIds.push(row.mediaFileId);
			}

			const handedBack = yieldLoop();
			if (handedBack) await handedBack;
		}

		// awaits: sequential — the page's findings are written before its progress is published
		await scanFindingsRepository.upsertDerived("audit", suspects);
		await scanFindingsRepository.removeForMediaFiles("audit", cleanIds);
		suspectCount += suspects.length;
		checked += rows.length;
		// awaits: sequential — progress is published before the loop yields to HTTP
		await options.onPage?.(checked);
		await yieldLoop();
	}, changedSinceSeconds);

	if (changedSinceSeconds === null) await scanFindingsRepository.removeUnseen("audit", runStartedAt);

	return { totalFilesChecked, suspectCount };
}

/**
 * Whether the catalog has changed since the last completed full audit. One
 * aggregate over `media_files` (count + newest update), never a per-file read;
 * an empty catalog needs no audit, while a never-completed one needs a full scan.
 */
export async function catalogChangedSinceAudit(lastCompletedAt: Date | null): Promise<boolean> {
	const revision = await mediaRepository.getCatalogAuditRevision();
	if (revision.fileCount === 0) return false;
	if (!lastCompletedAt) return true;

	const completedSecond = Math.floor(lastCompletedAt.getTime() / 1000);

	return revision.latestChangeSeconds !== null && revision.latestChangeSeconds >= completedSecond;
}

interface RecognizedIdentity {
	title: string;
	year: number | null;
	season: number | null;
	episode: number | null;
}

function recognizeMediaFile(row: MediaFileAuditRow): RecognizedIdentity {
	const recognizedResult = recognitionService.recognize(row.filePath);
	const fallbackParsed = parseFileName(row.fileName);

	return {
		title: recognizedResult?.identity.title ?? fallbackParsed?.title ?? row.fileName,
		year: recognizedResult?.identity.year ?? fallbackParsed?.year ?? null,
		season: recognizedResult?.identity.season ?? fallbackParsed?.season ?? null,
		episode: recognizedResult?.identity.episode ?? fallbackParsed?.episode ?? null,
	};
}

/** Year drift against the assigned release date: 3+ years is high severity, 2 is medium. */
function yearMismatchReason(recognizedYear: number, releaseDate: string): MediaFileAuditReason | null {
	const assignedYear = extractYear(releaseDate);
	if (assignedYear === undefined || !exceedsYearTolerance(recognizedYear, assignedYear)) return null;

	const yearDiff = Math.abs(recognizedYear - assignedYear);

	return {
		code: "year_mismatch",
		severity: yearDiff >= 3 ? "high" : "medium",
		params: { recognizedYear, assignedYear, diff: yearDiff },
	};
}

/** TV-only: episode and season numbers that disagree with the assigned ones. */
function tvNumberReasons(row: MediaFileAuditRow, recognized: RecognizedIdentity): MediaFileAuditReason[] {
	const reasons: MediaFileAuditReason[] = [];

	if (recognized.episode !== null && row.episodeNumber !== null && recognized.episode !== row.episodeNumber) {
		reasons.push({
			code: "episode_mismatch",
			severity: "high",
			params: { recognizedEpisode: recognized.episode, assignedEpisode: row.episodeNumber },
		});
	}

	if (recognized.season !== null && row.seasonNumber !== null && recognized.season !== row.seasonNumber) {
		reasons.push({
			code: "season_mismatch",
			severity: "high",
			params: { recognizedSeason: recognized.season, assignedSeason: row.seasonNumber },
		});
	}

	return reasons;
}

export function auditMediaFileRow(row: MediaFileAuditRow): CurationSuspect | null {
	const recognized = recognizeMediaFile(row);
	const reasons: MediaFileAuditReason[] = [];

	if (isSequelMismatch(recognized.title, { title: row.metadataTitle, originalTitle: row.metadataOriginalTitle })) {
		reasons.push({
			code: "sequel_mismatch",
			severity: "high",
			params: { recognizedTitle: recognized.title, assignedTitle: row.metadataTitle },
		});
	}

	if (recognized.year && row.metadataReleaseDate) {
		const yearReason = yearMismatchReason(recognized.year, row.metadataReleaseDate);
		if (yearReason) reasons.push(yearReason);
	}

	const simTitle = rankCandidates(
		[{ title: row.metadataTitle, originalTitle: row.metadataOriginalTitle ?? undefined }],
		recognized.title,
		recognized.year ?? undefined,
	)[0];
	const simScore = simTitle ? Number(simTitle.score.toFixed(3)) : 0;

	if (simScore < systemSettingsStore.get("metadata.minMatchScore") && !reasons.some((r) => r.code === "sequel_mismatch")) {
		reasons.push({
			code: "title_mismatch",
			severity: "high",
			params: { recognizedTitle: recognized.title, assignedTitle: row.metadataTitle },
		});
	}

	if (row.libraryType === "tv_shows") reasons.push(...tvNumberReasons(row, recognized));

	if (row.metadataMatchScore !== null && row.metadataMatchScore < REVIEW_MATCH_SCORE && reasons.length === 0) {
		reasons.push({
			code: "low_confidence",
			severity: "low",
			params: { percent: Math.round(row.metadataMatchScore * 100) },
		});
	}

	if (reasons.length === 0) return null;

	return {
		currentMetadata: {
			id: row.metadataId,
			title: row.metadataTitle,
			originalTitle: row.metadataOriginalTitle,
			releaseDate: row.metadataReleaseDate,
			matchScore: row.metadataMatchScore,
			seasonNumber: row.seasonNumber,
			episodeNumber: row.episodeNumber,
		},
		recognized,
		reasons,
		similarityScore: simScore,
	};
}
