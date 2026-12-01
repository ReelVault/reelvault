import { recognitionService } from "@/modules/recognition/recognition.service";
import type { RecognitionResult, RecognitionStrategyName } from "@/modules/recognition/recognition.types";
import { isPathWithinRoots, rootPathPrefixes } from "@/modules/scanner/utils/scanner.utils";
import { mediaRepository } from "@/repositories/media-files.repository";
import { resolveRecognitionStrategy } from "@/services/policies/library-policy.service";
import { throwIfAborted } from "@/utils/cancellation.utils";
import { extractYear } from "@/utils/media-match/normalize.utils";

/** One file's catalog identity next to what the configured strategy would recognize. */
export interface PreviewIdentity {
	readonly type: "movie" | "tv_show";
	readonly title: string;
	readonly year?: number | undefined;
	readonly season?: number | undefined;
	readonly episode?: number | undefined;
	readonly episodeEnd?: number | undefined;
}

export interface RecognitionPreviewEntry {
	readonly filePath: string;
	readonly currentIdentity: PreviewIdentity | null;
	readonly proposedIdentity: PreviewIdentity | null;
	readonly changed: boolean;
}

export interface RecognitionPreviewInput {
	readonly libraryId: string;
	/** Library paths to preview; an empty list previews every row of the library. */
	readonly paths: readonly string[];
	/** Candidate strategy to preview; without it, each file's resolved policy is used. */
	readonly strategy?: RecognitionStrategyName | undefined;
	readonly signal?: AbortSignal | undefined;
}

export const RECOGNITION_PREVIEW_LIMIT = 200;
const PREVIEW_PAGE_SIZE = 100;
/** Upper bound on catalog rows examined before the preview gives up. */
const MAX_PREVIEW_ROWS_SCANNED = 1_000;

interface PreviewRow {
	readonly id: string;
	readonly filePath: string;
}

interface CurrentIdentityRow {
	readonly metadataTitle: string;
	readonly metadataReleaseDate: string | null;
	readonly metadataType: string;
	readonly seasonNumber: number | null;
	readonly episodeNumber: number | null;
}

/**
 * Dry run for a recognition-strategy change: reads catalog rows and paths, never
 * writes a row or enqueues a job. The caller shows the result before applying the
 * policy change; at most `RECOGNITION_PREVIEW_LIMIT` files are returned.
 */
export async function previewRecognitionChanges(input: RecognitionPreviewInput): Promise<RecognitionPreviewEntry[]> {
	const prefixes = input.paths.length > 0 ? rootPathPrefixes(input.paths) : undefined;
	const seen = new Set<string>();
	const entries: RecognitionPreviewEntry[] = [];
	let scanned = 0;

	for (let page = 1; scanned < MAX_PREVIEW_ROWS_SCANNED; page++) {
		throwIfAborted(input.signal);
		const result = await mediaRepository.findPage<"id,filePath,fileName">({
			libraryId: input.libraryId,
			fields: "id,filePath,fileName",
			page,
			limit: PREVIEW_PAGE_SIZE,
		});

		for (const row of result.data) {
			scanned++;
			if (prefixes && !isPathWithinRoots(row.filePath, prefixes)) continue;
			if (seen.has(row.filePath)) continue;
			seen.add(row.filePath);

			entries.push(await previewRow(row, input.strategy));
			if (entries.length >= RECOGNITION_PREVIEW_LIMIT) return entries;
		}

		if (!result.hasMore) break;
	}

	return entries;
}

async function previewRow(row: PreviewRow, override?: RecognitionStrategyName): Promise<RecognitionPreviewEntry> {
	const [strategy, current] = await Promise.all([resolvePreviewStrategy(row.filePath, override), mediaRepository.findAuditRow(row.id)]);
	const currentIdentity = current === undefined ? null : toCurrentIdentity(current);
	const recognition = recognitionService.recognize(row.filePath, strategy);
	const proposedIdentity = recognition === null ? null : toProposedIdentity(recognition);

	return {
		filePath: row.filePath,
		currentIdentity,
		proposedIdentity,
		changed: identitiesDiffer(currentIdentity, proposedIdentity),
	};
}

async function resolvePreviewStrategy(filePath: string, override?: RecognitionStrategyName): Promise<RecognitionStrategyName> {
	if (override !== undefined) return override;

	return await resolveRecognitionStrategy(filePath);
}

function toCurrentIdentity(row: CurrentIdentityRow): PreviewIdentity {
	return {
		type: row.metadataType === "tv_show" ? "tv_show" : "movie",
		title: row.metadataTitle,
		year: extractYear(row.metadataReleaseDate ?? undefined),
		season: row.seasonNumber ?? undefined,
		episode: row.episodeNumber ?? undefined,
	};
}

function toProposedIdentity(result: RecognitionResult): PreviewIdentity {
	return {
		type: result.type,
		title: result.identity.title,
		year: result.identity.year,
		season: result.identity.season,
		episode: result.identity.episode,
		episodeEnd: result.identity.episodeEnd,
	};
}

function identitiesDiffer(current: PreviewIdentity | null, proposed: PreviewIdentity | null): boolean {
	if (current === null || proposed === null) return current !== proposed;

	return (
		current.type !== proposed.type ||
		current.title !== proposed.title ||
		current.year !== proposed.year ||
		current.season !== proposed.season ||
		current.episode !== proposed.episode ||
		current.episodeEnd !== proposed.episodeEnd
	);
}
