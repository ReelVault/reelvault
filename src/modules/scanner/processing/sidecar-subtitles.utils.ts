import { dirname, join } from "node:path";

import { subtitlesRepository } from "@/repositories/subtitles/subtitles.repository";
import { type DirectoryEntry, listDirectoryEntriesCached } from "@/utils/filesystem/directory.utils";
import { getExtension, getFileNameWithoutExt } from "@/utils/filesystem/path.utils";
import { LANGUAGE_TAG_PATTERN } from "@/utils/text/language.utils";

export const SIDECAR_SUBTITLE_EXTENSIONS = new Set(["srt", "ass", "ssa"]);

type SubtitleIndex = ReadonlyMap<string, readonly DirectoryEntry[]>;

/**
 * The index lives exactly as long as the cached listing it was built from: a
 * refreshed listing is a new array and gets a new index. Registration is by
 * lower-cased, dot-delimited prefix of every subtitle stem, so one lookup with
 * the video's base name replaces a walk over every entry in the directory.
 */
const subtitleIndexes = new WeakMap<DirectoryEntry[], SubtitleIndex>();

function buildSubtitleIndex(entries: DirectoryEntry[]): SubtitleIndex {
	const index = new Map<string, DirectoryEntry[]>();
	for (const entry of entries) {
		if (!(entry.isFile && SIDECAR_SUBTITLE_EXTENSIONS.has(getExtension(entry.name).slice(1)))) continue;

		const stem = getFileNameWithoutExt(entry.name).toLowerCase();
		let prefix = stem;
		while (prefix.length > 0) {
			const bucket = index.get(prefix);
			if (bucket) bucket.push(entry);
			else index.set(prefix, [entry]);

			const dot = prefix.lastIndexOf(".");
			if (dot === -1) break;
			prefix = prefix.slice(0, dot);
		}
	}

	return index;
}

function subtitleIndexFor(entries: DirectoryEntry[]): SubtitleIndex {
	let index = subtitleIndexes.get(entries);
	if (!index) {
		index = buildSubtitleIndex(entries);
		subtitleIndexes.set(entries, index);
	}

	return index;
}

export interface SidecarSubtitleCandidate {
	filePath: string;
	language: string;
	format: string;
	isDefault: boolean;
	isForced: boolean;
	isHearingImpaired: boolean;
}

const HEARING_IMPAIRED_TOKENS = new Set(["cc", "sdh", "hi"]);
/** `hi` is both the ISO 639-1 Hindi code and a scene shorthand for hearing-impaired; the record uses the 639-2 code. */
const HINDI_LANGUAGE_CODE = "hin";

export interface ParsedSubtitleTokens {
	extension: string;
	language?: string;
	isDefault: boolean;
	isForced: boolean;
	isHearingImpaired: boolean;
}

/**
 * Recognizes "<videoBase>[.<lang>][.<flag>...].<ext>" sidecar names. The video
 * base must match exactly (case-insensitive), so a sibling subtitle for another
 * episode is never attached by mistake.
 */
export function parseSidecarSubtitleName(videoBase: string, fileName: string): ParsedSubtitleTokens | null {
	return parseSidecarSubtitleNameFromBase(videoBase.toLowerCase(), fileName);
}

/** Variant for directory walks that already lower-cased the video base once. */
function parseSidecarSubtitleNameFromBase(base: string, fileName: string): ParsedSubtitleTokens | null {
	const extension = getExtension(fileName).slice(1);
	if (!SIDECAR_SUBTITLE_EXTENSIONS.has(extension)) return null;

	const stem = getFileNameWithoutExt(fileName);
	if (!stem.toLowerCase().startsWith(base)) return null;

	const rest = stem.slice(base.length);
	if (rest.length > 0 && !rest.startsWith(".")) return null;

	const tokens = rest.toLowerCase().split(".").filter(Boolean);
	const parsed: ParsedSubtitleTokens = { extension, isDefault: false, isForced: false, isHearingImpaired: false };
	// `hi` alone is Hindi; beside another language it is the hearing-impaired flag (`en.hi`).
	const hasOtherLanguage = tokens.some(
		(token) => token !== "hi" && !HEARING_IMPAIRED_TOKENS.has(token) && LANGUAGE_TAG_PATTERN.test(token.replaceAll("_", "-")),
	);

	for (const token of tokens) {
		const normalizedToken = token.replaceAll("_", "-");
		if (token === "default") parsed.isDefault = true;
		else if (token === "forced") parsed.isForced = true;
		else if (token === "hi" && !hasOtherLanguage) parsed.language = HINDI_LANGUAGE_CODE;
		else if (HEARING_IMPAIRED_TOKENS.has(token)) parsed.isHearingImpaired = true;
		else if (!parsed.language && LANGUAGE_TAG_PATTERN.test(normalizedToken)) parsed.language = normalizedToken;
		else return null;
	}

	return parsed;
}

export async function findSidecarSubtitles(videoFilePath: string): Promise<SidecarSubtitleCandidate[]> {
	const directory = dirname(videoFilePath);
	const baseLower = getFileNameWithoutExt(videoFilePath).toLowerCase();
	const entries = await listDirectoryEntriesCached(directory);
	if (!entries) return [];

	const matches = subtitleIndexFor(entries).get(baseLower);
	if (!matches) return [];

	const candidates: SidecarSubtitleCandidate[] = [];
	for (const entry of matches) {
		const parsed = parseSidecarSubtitleNameFromBase(baseLower, entry.name);
		if (!parsed) continue;

		candidates.push({
			filePath: join(directory, entry.name),
			language: parsed.language ?? "und",
			format: parsed.extension,
			isDefault: parsed.isDefault,
			isForced: parsed.isForced,
			isHearingImpaired: parsed.isHearingImpaired,
		});
	}

	// No per-candidate stat: `isFile` came from the cached listing and the parse
	// above is the authoritative base-name match. A subtitle removed within the
	// listing TTL can still be discovered, but the import stays idempotent and
	// the next refresh of the listing drops it.
	return candidates.toSorted((a, b) => a.filePath.localeCompare(b.filePath));
}

/**
 * Idempotent: a language already imported for this media file wins (first file
 * alphabetically), because the external-unique index keys (mediaFileId,
 * language, type) — two same-language files would otherwise collide. One
 * existence probe plus one bulk insert replace the per-candidate SELECT+INSERT.
 */
export async function importSidecarSubtitles(mediaFileId: string, videoFilePath: string) {
	const candidates = await findSidecarSubtitles(videoFilePath);
	if (candidates.length === 0) return 0;

	const seen = await subtitlesRepository.findExternalLanguagesByMediaFile(mediaFileId);
	const missing = candidates.filter((candidate) => {
		if (seen.has(candidate.language)) return false;
		seen.add(candidate.language);

		return true;
	});
	if (missing.length === 0) return 0;

	const inserted = await subtitlesRepository.insertReturning({
		values: missing.map((candidate) => ({
			mediaFileId,
			language: candidate.language,
			format: candidate.format,
			filePath: candidate.filePath,
			type: "external",
			isDefault: candidate.isDefault,
			isForced: candidate.isForced,
			isHearingImpaired: candidate.isHearingImpaired,
		})),
		onConflict: "doNothing",
	});

	return inserted.length;
}
