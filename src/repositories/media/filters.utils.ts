import { and, eq, exists, gte, isNotNull, lt, lte, notExists, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { anyOf, filterGte, filterLike, filterLte, parseCommaSeparated } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import { coerceBoolean, isFiniteNumber } from "@/utils/types/type.utils";

/**
 * Search shared by `q` and `fileName`: file name, path and id. Wildcards inside
 * the term are literal (see `filterLike`).
 */
export function fileNameSearchFilter(term: string): SQL {
	return anyOf(
		filterLike(schema.mediaFiles.fileName, term),
		filterLike(schema.mediaFiles.filePath, term),
		filterLike(schema.mediaFiles.id, term),
	);
}

/** `false` and `"false"` are the same filter value; an unrecognized string is false. */
export function booleanFilter(column: SQLiteColumn, value: boolean | string): SQL {
	return eq(column, coerceBoolean(value));
}

/** Numeric bounds are inclusive; `size` is bytes, `duration` seconds, `bitRate` bits/s. */
export function numberRangeFilter(column: SQLiteColumn, value: number, bound: "from" | "to"): SQL | undefined {
	if (!isFiniteNumber(value)) return undefined;

	return bound === "from" ? filterGte(column, value) : filterLte(column, value);
}

export function formatNameFilter(value: string): SQL {
	// ffprobe reports comma-separated container names ("matroska,webm"), so a
	// substring match is the only form that works for the stored values.
	return filterLike(schema.mediaFiles.formatName, value);
}

/** `addedFrom`/`addedTo` are ISO timestamps over `created_at`, inclusive. */
export function addedAtFilter(value: string, bound: "from" | "to"): SQL | undefined {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return undefined;

	return bound === "from" ? gte(schema.mediaFiles.createdAt, date) : lte(schema.mediaFiles.createdAt, date);
}

type MediaFileRelationTable = SQLiteTable & { mediaFileId: SQLiteColumn };

/** EXISTS probe anchored on the outer media file, so no table name is spelled as a string. */
function relationProbe(table: MediaFileRelationTable, condition: SQL): SQLWrapper {
	return databaseFactory
		.getClient()
		.select({ one: sql`1` })
		.from(table)
		.where(and(eq(table.mediaFileId, schema.mediaFiles.id), condition));
}

function relationExists(table: MediaFileRelationTable, condition: SQL): SQL {
	return exists(relationProbe(table, condition));
}

function relationNotExists(table: MediaFileRelationTable, condition: SQL): SQL {
	return notExists(relationProbe(table, condition));
}

/**
 * Canonical resolution buckets. Each value covers `[minHeight, nextMinHeight)`,
 * so an odd height (576, 1440, 4320) lands in the same bucket the catalog
 * filter-options endpoint reports. `other` covers everything below 480p.
 */
const RESOLUTION_FILTER_BUCKETS = [
	{ value: "2160p", minHeight: 2160 },
	{ value: "1080p", minHeight: 1080 },
	{ value: "720p", minHeight: 720 },
	{ value: "480p", minHeight: 480 },
	{ value: "other", minHeight: 0 },
] as const;

type ResolutionBucket = (typeof RESOLUTION_FILTER_BUCKETS)[number]["value"];

/** ffprobe names and client spellings collapse into the same server-driven option. */
const RESOLUTION_BUCKET_BY_LABEL: Record<string, ResolutionBucket> = {
	"240p": "other",
	"360p": "other",
	"480p": "480p",
	sd: "480p",
	"576p": "480p",
	"720p": "720p",
	hd: "720p",
	"1080p": "1080p",
	"1080i": "1080p",
	fhd: "1080p",
	"1440p": "1080p",
	qhd: "1080p",
	"2160p": "2160p",
	"4k": "2160p",
	uhd: "2160p",
	"4320p": "2160p",
	"8k": "2160p",
	other: "other",
};

/** The CASE expression shared with the catalog options reader, so options and filters cannot drift. */
export function resolutionBucketExpression(column: SQLiteColumn): SQL<string> {
	const cases = RESOLUTION_FILTER_BUCKETS.slice(0, -1).map((bucket) => sql`when ${column} >= ${bucket.minHeight} then ${bucket.value}`);

	return sql<string>`case ${sql.join(cases, sql` `)} else ${RESOLUTION_FILTER_BUCKETS.at(-1)?.value ?? "other"} end`;
}

export function resolutionFilter(value: string): SQL {
	const column = schema.mediaFileVideoStreams.height;
	const conditions = (parseCommaSeparated(value) ?? []).flatMap((label) => {
		const bucket = RESOLUTION_BUCKET_BY_LABEL[label.trim().toLowerCase()];
		if (bucket === undefined) return [];

		const index = RESOLUTION_FILTER_BUCKETS.findIndex((candidate) => candidate.value === bucket);
		if (index === -1) return [];

		const minHeight = RESOLUTION_FILTER_BUCKETS[index]?.minHeight ?? 0;
		// Buckets run high to low: the upper bound is the larger bucket above this one.
		const upper = RESOLUTION_FILTER_BUCKETS[index - 1];
		const range = upper === undefined ? gte(column, minHeight) : sql`${gte(column, minHeight)} AND ${lt(column, upper.minHeight)}`;

		return [relationExists(schema.mediaFileVideoStreams, range)];
	});

	return anyOf(...conditions);
}

const HDR10_TRANSFER = "smpte2084";
const HLG_TRANSFER = "arib-std-b67";

function lowerEquals(column: SQLiteColumn, value: string): SQL {
	return sql`LOWER(${column}) = ${value}`;
}

function anyHdrCondition(): SQL {
	return anyOf(
		lowerEquals(schema.mediaFileVideoStreams.colorTransfer, HDR10_TRANSFER),
		lowerEquals(schema.mediaFileVideoStreams.colorTransfer, HLG_TRANSFER),
		isNotNull(schema.mediaFileVideoStreams.doviProfile),
	);
}

/**
 * `hdr` is a token, not a boolean: `none`/`sdr`/`false` mean no HDR video
 * stream, `true`/`any` mean at least one, `hdr10` and `hlg` match the reported
 * transfer characteristic, `dolby_vision` matches a Dolby Vision profile.
 * Unrecognized tokens match nothing. A file with no video stream counts as
 * having no HDR stream.
 */
export function hdrFilter(value: string): SQL {
	const token = value.trim().toLowerCase();
	const table = schema.mediaFileVideoStreams;

	if (token === "none" || token === "sdr" || token === "false") return relationNotExists(table, anyHdrCondition());
	if (token === "true" || token === "any" || token === "hdr" || token === "yes") return relationExists(table, anyHdrCondition());
	if (token === "hdr10" || token === "pq") {
		return relationExists(table, lowerEquals(schema.mediaFileVideoStreams.colorTransfer, HDR10_TRANSFER));
	}
	if (token === "hlg") {
		return relationExists(table, lowerEquals(schema.mediaFileVideoStreams.colorTransfer, HLG_TRANSFER));
	}
	if (token === "dolby_vision" || token === "dovi" || token === "dv") {
		return relationExists(table, isNotNull(schema.mediaFileVideoStreams.doviProfile));
	}

	return sql`1 = 0`;
}

/** Alias groups collapse ffprobe codec names and client spellings into one filter. */
const VIDEO_CODEC_GROUPS: ReadonlyArray<readonly string[]> = [
	["h264", "avc", "avc1"],
	["hevc", "h265", "hvc1"],
	["av1", "av01"],
	["vp9", "vp09"],
	["vp8", "vp08"],
	["mpeg2", "mpeg2video"],
	["mpeg4", "xvid", "divx"],
	["wmv", "wmv3"],
];

const AUDIO_CODEC_GROUPS: ReadonlyArray<readonly string[]> = [
	["aac"],
	["mp3", "mp2"],
	["opus"],
	["vorbis"],
	["ac3", "dd"],
	["eac3", "e-ac-3", "ddp"],
	["truehd"],
	["dts", "dca", "dtshd"],
	["flac"],
	["pcm", "pcm_s16le", "pcm_s24le", "pcm_s32le"],
	["alac"],
];

const LANGUAGE_GROUPS: ReadonlyArray<readonly string[]> = [
	["en", "eng"],
	["de", "deu", "ger"],
	["fr", "fra", "fre"],
	["es", "spa"],
	["it", "ita"],
	["pt", "por"],
	["nl", "nld", "dut"],
	["pl", "pol"],
	["ru", "rus"],
	["ja", "jpn"],
	["zh", "zho", "chi"],
	["ko", "kor"],
	["sv", "swe"],
	["da", "dan"],
	["no", "nor"],
	["fi", "fin"],
	["cs", "ces", "cze"],
	["sk", "slk", "slo"],
	["uk", "ukr"],
	["ar", "ara"],
	["hi", "hin"],
	["tr", "tur"],
	["el", "ell", "gre"],
	["hu", "hun"],
	["ro", "ron", "rum"],
];

function aliasesFor(token: string, groups: ReadonlyArray<readonly string[]>): string[] {
	const normalized = token.trim().toLowerCase();
	const group = groups.find((aliases) => aliases.includes(normalized));

	return group ? [...group] : [normalized];
}

/** Comma-separated values are OR-ed; every value keeps its canonical aliases. */
function matchingAliases(value: string, groups: ReadonlyArray<readonly string[]>): string[] {
	return (parseCommaSeparated(value) ?? []).flatMap((token) => aliasesFor(token, groups));
}

function lowerIn(column: SQLiteColumn, aliases: string[]): SQL {
	return anyOf(...aliases.map((alias) => lowerEquals(column, alias)));
}

export function videoCodecFilter(value: string): SQL {
	const table = schema.mediaFileVideoStreams;

	return relationExists(table, lowerIn(table.codecName, matchingAliases(value, VIDEO_CODEC_GROUPS)));
}

export function audioCodecFilter(value: string): SQL {
	const table = schema.mediaFileAudioStreams;

	return relationExists(table, lowerIn(table.codecName, matchingAliases(value, AUDIO_CODEC_GROUPS)));
}

export function audioLanguageFilter(value: string): SQL {
	const table = schema.mediaFileAudioStreams;

	return relationExists(table, lowerIn(table.language, matchingAliases(value, LANGUAGE_GROUPS)));
}

export function subtitleLanguageFilter(value: string): SQL {
	const table = schema.subtitles;

	return relationExists(table, lowerIn(table.language, matchingAliases(value, LANGUAGE_GROUPS)));
}

/**
 * Sort key for `resolution`: the height of the file's default video stream,
 * falling back to the lowest stream index. `COALESCE` keeps files without a
 * video stream at the same end of both ascending and descending pages.
 */
export const defaultVideoStreamHeight = sql`(SELECT COALESCE((
	SELECT ${schema.mediaFileVideoStreams.height}
	FROM ${schema.mediaFileVideoStreams}
	WHERE ${schema.mediaFileVideoStreams.mediaFileId} = ${schema.mediaFiles.id}
	ORDER BY ${schema.mediaFileVideoStreams.isDefault} DESC, ${schema.mediaFileVideoStreams.index}
	LIMIT 1
), 0))`;
