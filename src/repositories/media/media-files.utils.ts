import type {
	CreateMediaFile,
	FieldsConfig,
	MediaFileConfiguration,
	MediaFileFilters,
	MediaFileSorting,
	MediaFileWithRelation,
} from "@reelvault/sdk/common";
import { eq, getTableColumns, inArray, type SQL, type SQLChunk, sql } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import type { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { includesField } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { filterEquals, filterLike } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import type { QueryMap } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { createPreparedQuery } from "@/integrations/drizzle-orm/query/prepared-queries.utils";
import { defineTableAccess } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import { buildRelationProjection } from "@/integrations/drizzle-orm/utils/media-file-projection.builder";
import {
	aliasedColumns,
	booleanKeysOf,
	dateKeysOf,
	jsonObjectRow,
	orderedJsonArray,
	parseJsonRelationArray,
	parseJsonRelationObject,
} from "@/integrations/drizzle-orm/utils/relation-json.utils";
import { buildContentRatingPolicyFilter, type ContentRatingPolicyFilter } from "@/repositories/catalog/metadata-filters.utils";
import { groupBy, toMap } from "@/utils/array/array.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import {
	addedAtFilter,
	audioCodecFilter,
	audioLanguageFilter,
	booleanFilter,
	fileNameSearchFilter,
	formatNameFilter,
	hdrFilter,
	numberRangeFilter,
	resolutionFilter,
	subtitleLanguageFilter,
	videoCodecFilter,
} from "./filters.utils";

const logger = createLogger("MediaFilesRepository");

export type MediaRelationClient = ReturnType<typeof databaseFactory.getClient>;

/**
 * Full-projection relation reads are fixed SQL: the id list travels as one JSON
 * parameter through `json_each`, so each statement is prepared once per
 * connection instead of being rebuilt for every page (measured 55.6 → 14.6 µs
 * for the four reads behind one media file).
 */
const idListSubquery = sql`(SELECT value FROM json_each(${sql.placeholder("ids")}))`;

export const preparedVideoStreams = createPreparedQuery((client: MediaRelationClient) =>
	client.select().from(schema.mediaFileVideoStreams).where(inArray(schema.mediaFileVideoStreams.mediaFileId, idListSubquery)).prepare(),
);

export const preparedAudioStreams = createPreparedQuery((client: MediaRelationClient) =>
	client.select().from(schema.mediaFileAudioStreams).where(inArray(schema.mediaFileAudioStreams.mediaFileId, idListSubquery)).prepare(),
);

export const preparedSubtitles = createPreparedQuery((client: MediaRelationClient) =>
	client.select().from(schema.subtitles).where(inArray(schema.subtitles.mediaFileId, idListSubquery)).prepare(),
);

/** One grouped count per relation — list projections ask for totals, never the stream rows. */
export const preparedAudioStreamCounts = createPreparedQuery((client: MediaRelationClient) =>
	client
		.select({ mediaFileId: schema.mediaFileAudioStreams.mediaFileId, count: sql<number>`count(*)`.mapWith(Number) })
		.from(schema.mediaFileAudioStreams)
		.where(inArray(schema.mediaFileAudioStreams.mediaFileId, idListSubquery))
		.groupBy(schema.mediaFileAudioStreams.mediaFileId)
		.prepare(),
);

export const preparedSubtitleCounts = createPreparedQuery((client: MediaRelationClient) =>
	client
		.select({ mediaFileId: schema.subtitles.mediaFileId, count: sql<number>`count(*)`.mapWith(Number) })
		.from(schema.subtitles)
		.where(inArray(schema.subtitles.mediaFileId, idListSubquery))
		.groupBy(schema.subtitles.mediaFileId)
		.prepare(),
);

export const preparedLibraries = createPreparedQuery((client: MediaRelationClient) =>
	client.select().from(schema.libraries).where(inArray(schema.libraries.id, idListSubquery)).prepare(),
);

/** Relation bundle as loaded from the database — only includes entries where ALL relations are present. */
export interface LoadedMediaFileRelations {
	videoStreams: Array<typeof schema.mediaFileVideoStreams.$inferSelect>;
	audioStreams: Array<typeof schema.mediaFileAudioStreams.$inferSelect>;
	subtitles: Array<typeof schema.subtitles.$inferSelect>;
	library: MediaFileWithRelation["library"];
	audioStreamCount?: number;
	subtitleCount?: number;
}

export interface StreamCountRow {
	mediaFileId: string;
	count: number;
}

/** Groups the loaded relation rows per media file. A file whose library is gone is left out of the result, but never silently. */
export function assembleRelations(
	mediaFileRows: Array<{ id: string; libraryId: string }>,
	loaded: {
		videoStreams: Array<typeof schema.mediaFileVideoStreams.$inferSelect>;
		audioStreams: Array<typeof schema.mediaFileAudioStreams.$inferSelect>;
		subtitles: Array<typeof schema.subtitles.$inferSelect>;
		libraries: Array<MediaFileWithRelation["library"]>;
		audioCounts?: StreamCountRow[] | undefined;
		subtitleCounts?: StreamCountRow[] | undefined;
	},
): Map<string, LoadedMediaFileRelations> {
	const { videoStreams, audioStreams, subtitles, libraries, audioCounts, subtitleCounts } = loaded;

	const librariesById = toMap(libraries, (library) => library.id);
	const libraryIdByMediaFileId = toMap(
		mediaFileRows,
		(mediaFile) => mediaFile.id,
		(mediaFile) => mediaFile.libraryId,
	);
	const videosByMediaFileId = groupBy(
		videoStreams.filter((item) => hasMediaFileId(item)),
		(item) => item.mediaFileId,
	);
	const audioByMediaFileId = groupBy(
		audioStreams.filter((item) => hasMediaFileId(item)),
		(item) => item.mediaFileId,
	);
	const subtitlesByMediaFileId = groupBy(
		subtitles.filter((item) => hasMediaFileId(item)),
		(item) => item.mediaFileId,
	);
	let audioCountsByMediaFileId: Map<string, number> | undefined;
	if (audioCounts) {
		audioCountsByMediaFileId = toMap(
			audioCounts,
			(row) => row.mediaFileId,
			(row) => row.count,
		);
	}
	let subtitleCountsByMediaFileId: Map<string, number> | undefined;
	if (subtitleCounts) {
		subtitleCountsByMediaFileId = toMap(
			subtitleCounts,
			(row) => row.mediaFileId,
			(row) => row.count,
		);
	}

	const result = new Map<string, LoadedMediaFileRelations>();
	for (const { id: mediaFileId } of mediaFileRows) {
		const libraryId = libraryIdByMediaFileId.get(mediaFileId) ?? "";
		const library = librariesById.get(libraryId);
		if (!library) {
			// Dangling libraryId (library removed out from under the row). The row
			// cannot satisfy MediaFileWithRelation's `library` contract, so it is
			// omitted from results — but never silently.
			logger.warn("Media file references a missing library — omitted from results", { mediaFileId, libraryId });
			continue;
		}

		result.set(mediaFileId, {
			videoStreams: videosByMediaFileId.get(mediaFileId) ?? [],
			audioStreams: audioByMediaFileId.get(mediaFileId) ?? [],
			subtitles: subtitlesByMediaFileId.get(mediaFileId) ?? [],
			library,
			...(audioCountsByMediaFileId ? { audioStreamCount: audioCountsByMediaFileId.get(mediaFileId) ?? 0 } : {}),
			...(subtitleCountsByMediaFileId ? { subtitleCount: subtitleCountsByMediaFileId.get(mediaFileId) ?? 0 } : {}),
		});
	}

	return result;
}

function hasMediaFileId<T>(item: T): item is T & { mediaFileId: string } {
	return typeof item === "object" && item !== null && "mediaFileId" in item && typeof item.mediaFileId === "string";
}

export const mediaFiles = defineTableAccess("mediaFiles", {
	primaryKeyColumn: "id",
});
export const mediaFileVideoStreams = defineTableAccess("mediaFileVideoStreams", {
	primaryKeyColumn: "mediaFileId",
});
export const mediaFileAudioStreams = defineTableAccess("mediaFileAudioStreams", {
	primaryKeyColumn: "mediaFileId",
});
export const mediaFileSubtitles = defineTableAccess("subtitles", {
	primaryKeyColumn: "id",
});
export const videoStreamColumns = getTableColumns(schema.mediaFileVideoStreams);
export const audioStreamColumns = getTableColumns(schema.mediaFileAudioStreams);
export const subtitleColumns = getTableColumns(schema.subtitles);
export const libraryColumns = {
	id: schema.libraries.id,
	name: schema.libraries.name,
	type: schema.libraries.type,
	createdAt: schema.libraries.createdAt,
	updatedAt: schema.libraries.updatedAt,
};

/**
 * Single-row relation bundle: the whole graph of one media file as JSON in one
 * statement, for reads anchored on a single id (`getById`, `findByFilePath`).
 * Pages keep the four batched reads below — one scan per relation across the id
 * list beats per-row correlated subqueries there (measured), while a single row
 * has nothing to batch.
 */
const libraryTableColumns = getTableColumns(schema.libraries);

function mediaRelationJsonArray(
	columns: Record<string, SQLiteColumn>,
	table: SQLiteTable,
	where: SQLChunk,
	orderBy: SQLChunk,
): SQL<string> {
	const { selectList, pairs } = aliasedColumns(columns, "");

	return orderedJsonArray(selectList, pairs, sql`${table} WHERE ${where}`, orderBy);
}

export const mediaFileRelationsJson = {
	videoStreams: mediaRelationJsonArray(
		videoStreamColumns,
		schema.mediaFileVideoStreams,
		sql`${schema.mediaFileVideoStreams.mediaFileId} = ${schema.mediaFiles.id}`,
		schema.mediaFileVideoStreams.index,
	),
	audioStreams: mediaRelationJsonArray(
		audioStreamColumns,
		schema.mediaFileAudioStreams,
		sql`${schema.mediaFileAudioStreams.mediaFileId} = ${schema.mediaFiles.id}`,
		schema.mediaFileAudioStreams.index,
	),
	subtitles: mediaRelationJsonArray(
		subtitleColumns,
		schema.subtitles,
		sql`${schema.subtitles.mediaFileId} = ${schema.mediaFiles.id}`,
		schema.subtitles.createdAt,
	),
	library: (() => {
		const { selectList, pairs } = aliasedColumns(libraryTableColumns, "");
		const from = sql`${schema.libraries} WHERE ${schema.libraries.id} = ${schema.mediaFiles.libraryId}`;

		return jsonObjectRow(selectList, pairs, from);
	})(),
};

export const preparedMediaFileRelations = createPreparedQuery((client: MediaRelationClient) =>
	client
		.select(mediaFileRelationsJson)
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.id, sql.placeholder("id")))
		.prepare(),
);

/**
 * Single-id media read: the row and its relation bundle in one statement
 * (the episode bundle's shape), so `findByIdForRead`/`getById` cost one
 * statement instead of a row read plus the relation read. The row rides as
 * plain columns, so drizzle still maps its types; only the relations are JSON.
 */
export const preparedMediaFileWithRelations = createPreparedQuery((client: MediaRelationClient) =>
	client
		.select({ data: getTableColumns(schema.mediaFiles), ...mediaFileRelationsJson })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.id, sql.placeholder("id")))
		.prepare(),
);

/** Row shape returned by {@link preparedMediaFileWithRelations}. */
export interface MergedMediaFileRelationsRow extends MediaFileRelationsRow {
	data: typeof schema.mediaFiles.$inferSelect;
}

/** Reads the single-id bundle back into row + relations; `undefined` when the file's library row is gone. */
export function parseMediaFileWithRelations(
	row: MergedMediaFileRelationsRow,
): (typeof schema.mediaFiles.$inferSelect & LoadedMediaFileRelations) | undefined {
	const relations = parseMediaFileRelations(row.data, row);

	return relations ? { ...row.data, ...relations } : undefined;
}

/**
 * True when the default relation bundle can serve a read: every stream relation
 * is requested and no relation has an explicit field projection. Shared by the
 * single-id bundle and the one-row branch of `loadRelations`.
 */
export function canUseRelationBundle<F extends string>(fields?: FieldsConfig<F>): boolean {
	const projected = Object.values(fields?.relations ?? {}).some((relation) => relation.length > 0);

	return (
		!(projected || isFieldRequested(fields, "audioStreamCount") || isFieldRequested(fields, "subtitleCount")) &&
		includesField(fields, "videoStreams") &&
		includesField(fields, "audioStreams") &&
		includesField(fields, "subtitles")
	);
}

/**
 * Whether the stream rows may load under the route's stream gate: an unset or
 * on gate keeps today's `fields`-driven reads; a gate off still loads a
 * relation the field list itself names (the empty default projection names
 * none, so the gated default page skips all three stream reads). The counts
 * and the library are not gated — counts follow `fields` alone and the
 * library anchors the missing-library completeness contract.
 */
export function streamsGateAllows<F extends string>(fields: FieldsConfig<F> | undefined, includeStreams: boolean | undefined): boolean {
	return includeStreams !== false || (fields?.fields.length ?? 0) > 0;
}

/**
 * Grouped counts over the same id list — loading the stream rows instead would
 * hydrate and serialize every track just to show a total. Never run when the
 * field projection did not ask for that count.
 */
export async function loadStreamCounts<F extends string>(
	client: MediaRelationClient,
	ids: string,
	fields: FieldsConfig<F> | undefined,
): Promise<{ audioCounts: StreamCountRow[] | undefined; subtitleCounts: StreamCountRow[] | undefined }> {
	let audioCounts: StreamCountRow[] | undefined;
	let subtitleCounts: StreamCountRow[] | undefined;
	if (isFieldRequested(fields, "audioStreamCount")) {
		audioCounts = await preparedAudioStreamCounts(client).execute({ ids });
	}
	if (isFieldRequested(fields, "subtitleCount")) {
		subtitleCounts = await preparedSubtitleCounts(client).execute({ ids });
	}

	return { audioCounts, subtitleCounts };
}

/** Unlike `includesField`, an omitted field list does not implicitly request a projected count. */
export function isFieldRequested<F extends string>(fields: FieldsConfig<F> | undefined, field: string): boolean {
	return fields?.fields.includes(field) === true;
}

/** The per-relation projections the field config asks for. */
export function relationProjections<F extends string>(fields?: FieldsConfig<F>) {
	let videoProjection: typeof videoStreamColumns | undefined;
	if (fields?.relations.videoStreams?.length) {
		videoProjection = buildRelationProjection(fields.relations.videoStreams, videoStreamColumns, ["mediaFileId"]);
	}
	let audioProjection: typeof audioStreamColumns | undefined;
	if (fields?.relations.audioStreams?.length) {
		audioProjection = buildRelationProjection(fields.relations.audioStreams, audioStreamColumns, ["mediaFileId"]);
	}
	let libraryProjection: typeof libraryColumns | undefined;
	if (fields?.relations.library?.length) {
		libraryProjection = buildRelationProjection(fields.relations.library, libraryColumns, ["id"]);
	}
	let subtitleProjection: typeof subtitleColumns | undefined;
	if (fields?.relations.subtitles?.length) {
		subtitleProjection = buildRelationProjection(fields.relations.subtitles, subtitleColumns, ["mediaFileId"]);
	}

	return { videoProjection, audioProjection, libraryProjection, subtitleProjection };
}

/** Local videos are movies in the SDK media-file contract. */
export function toSdkLibraryRelation<T extends { id: string; type?: string; createdAt?: unknown; updatedAt?: unknown }>(
	library: T,
): Omit<T, "type" | "createdAt" | "updatedAt"> & { type: "movies" | "tv_shows"; createdAt: string; updatedAt: string } {
	return {
		...library,
		type: library.type === "tv_shows" ? "tv_shows" : "movies",
		createdAt: toIsoTimestamp(library.createdAt),
		updatedAt: toIsoTimestamp(library.updatedAt),
	};
}

export interface MediaFileRelationsRow {
	videoStreams: string;
	audioStreams: string;
	subtitles: string;
	library: string | null;
}

const videoStreamRevive = { booleanKeys: booleanKeysOf(videoStreamColumns), dateKeys: dateKeysOf(videoStreamColumns) };
const audioStreamRevive = { booleanKeys: booleanKeysOf(audioStreamColumns), dateKeys: dateKeysOf(audioStreamColumns) };
const subtitleRevive = { booleanKeys: booleanKeysOf(subtitleColumns), dateKeys: dateKeysOf(subtitleColumns) };
const libraryRevive = { booleanKeys: booleanKeysOf(libraryTableColumns), dateKeys: dateKeysOf(libraryTableColumns) };
const videoStreamKeys = Object.keys(videoStreamColumns);
const audioStreamKeys = Object.keys(audioStreamColumns);
const subtitleKeys = Object.keys(subtitleColumns);
const libraryKeys = Object.keys(libraryTableColumns);

/** A stored timestamp fills the SDK DTO as an ISO string; projected rows that dropped the column keep the epoch placeholder the field mask then drops. */
function toIsoTimestamp(value: unknown): string {
	if (value instanceof Date) return value.toISOString();
	if (typeof value === "string") return value;

	return new Date(0).toISOString();
}

/** The stored file row and its relations fill the SDK media-file DTO: every timestamp serializes to ISO. */
export interface LocalMediaFileWithRelation extends MediaFileWithRelation, MediaFileConfiguration {
	defaultVideoHeight: number;
}

export function toWireMediaFileWithRelations(
	row: typeof schema.mediaFiles.$inferSelect & LoadedMediaFileRelations,
): LocalMediaFileWithRelation {
	return {
		...row,
		createdAt: toIsoTimestamp(row.createdAt),
		updatedAt: toIsoTimestamp(row.updatedAt),
		subtitles: row.subtitles.map((subtitle) => ({
			...subtitle,
			createdAt: toIsoTimestamp(subtitle.createdAt),
			updatedAt: toIsoTimestamp(subtitle.updatedAt),
		})),
		library: {
			...row.library,
			createdAt: toIsoTimestamp(row.library.createdAt),
			updatedAt: toIsoTimestamp(row.library.updatedAt),
		},
	};
}

/** Reads the single-row bundle back into DTO items; `undefined` when the file's library row is gone (logged, like `assembleRelations`). */
export function parseMediaFileRelations(
	mediaFile: { id: string; libraryId: string },
	row: MediaFileRelationsRow,
): LoadedMediaFileRelations | undefined {
	const library = parseJsonRelationObject<MediaFileWithRelation["library"]>(row.library, libraryKeys, libraryRevive);
	if (library) {
		for (const key of ["createdAt", "updatedAt"] as const) {
			const value: unknown = Reflect.get(library, key);
			if (value instanceof Date) Reflect.set(library, key, value.toISOString());
		}
	}
	if (!library) {
		logger.warn("Media file references a missing library — omitted from results", {
			mediaFileId: mediaFile.id,
			libraryId: mediaFile.libraryId,
		});

		return undefined;
	}

	return {
		videoStreams: parseJsonRelationArray<typeof schema.mediaFileVideoStreams.$inferSelect>(
			row.videoStreams,
			videoStreamKeys,
			videoStreamRevive,
		),
		audioStreams: parseJsonRelationArray<typeof schema.mediaFileAudioStreams.$inferSelect>(
			row.audioStreams,
			audioStreamKeys,
			audioStreamRevive,
		),
		subtitles: parseJsonRelationArray<typeof schema.subtitles.$inferSelect>(row.subtitles, subtitleKeys, subtitleRevive),
		library,
	};
}

export const mediaFileAuditProjection = {
	mediaFileId: schema.mediaFiles.id,
	fileName: schema.mediaFiles.fileName,
	filePath: schema.mediaFiles.filePath,
	libraryId: schema.mediaFiles.libraryId,
	libraryName: schema.libraries.name,
	libraryType: schema.libraries.type,
	metadataId: schema.metadata.id,
	metadataTitle: schema.metadata.title,
	metadataOriginalTitle: schema.metadata.originalTitle,
	metadataReleaseDate: schema.metadata.releaseDate,
	metadataMatchScore: schema.metadata.matchScore,
	metadataType: schema.metadata.type,
	episodeNumber: schema.episodes.episodeNumber,
	seasonNumber: schema.seasons.seasonNumber,
};

export interface MediaFileAuditRow {
	mediaFileId: string;
	fileName: string;
	filePath: string;
	libraryId: string;
	libraryName: string | null;
	libraryType: string;
	metadataId: string;
	metadataTitle: string;
	metadataOriginalTitle: string | null;
	metadataReleaseDate: string | null;
	metadataMatchScore: number | null;
	metadataType: string;
	episodeNumber: number | null;
	seasonNumber: number | null;
}

export const AUDIT_ROW_PAGE_SIZE = 1000;

/** The public media file filters plus the server-derived rating ceiling, which a client query can never set. */
export type MediaFileQueryFilters = MediaFileFilters & { contentRatingPolicy?: ContentRatingPolicyFilter | undefined };

export const mediaFileQueryMap: QueryMap<MediaFileQueryFilters, MediaFileSorting> = {
	filters: {
		contentRatingPolicy: (value: ContentRatingPolicyFilter) =>
			sql`${schema.mediaFiles.metadataId} IN (SELECT ${schema.metadata.id} FROM ${schema.metadata} WHERE ${buildContentRatingPolicyFilter(value)})`,
		libraryId: (value: string) => filterEquals(schema.mediaFiles.libraryId, value),
		metadataId: (value: string) => filterEquals(schema.mediaFiles.metadataId, value),
		movieId: (value: string) => filterEquals(schema.mediaFiles.movieId, value),
		episodeId: (value: string) => filterEquals(schema.mediaFiles.episodeId, value),
		filePath: (value: string) => filterLike(schema.mediaFiles.filePath, value),
		fileName: (value: string) => fileNameSearchFilter(value),
		q: (value: string) => fileNameSearchFilter(value),
		// `available` is the scanner's persisted availability verdict: a missing,
		// unreadable or undecodable file is disabled, so this equals `isEnabled`.
		available: (value: boolean | string) => booleanFilter(schema.mediaFiles.isEnabled, value),
		sizeFrom: (value: number) => numberRangeFilter(schema.mediaFiles.size, value, "from"),
		sizeTo: (value: number) => numberRangeFilter(schema.mediaFiles.size, value, "to"),
		durationFrom: (value: number) => numberRangeFilter(schema.mediaFiles.duration, value, "from"),
		durationTo: (value: number) => numberRangeFilter(schema.mediaFiles.duration, value, "to"),
		bitrateFrom: (value: number) => numberRangeFilter(schema.mediaFiles.bitRate, value, "from"),
		bitrateTo: (value: number) => numberRangeFilter(schema.mediaFiles.bitRate, value, "to"),
		formatName: (value: string) => formatNameFilter(value),
		isDefault: (value: boolean | string) => booleanFilter(schema.mediaFiles.isDefault, value),
		isEnabled: (value: boolean | string) => booleanFilter(schema.mediaFiles.isEnabled, value),
		addedFrom: (value: string) => addedAtFilter(value, "from"),
		addedTo: (value: string) => addedAtFilter(value, "to"),
		resolution: (value: string) => resolutionFilter(value),
		hdr: (value: string) => hdrFilter(value),
		videoCodec: (value: string) => videoCodecFilter(value),
		audioCodec: (value: string) => audioCodecFilter(value),
		audioLanguage: (value: string) => audioLanguageFilter(value),
		subtitleLanguage: (value: string) => subtitleLanguageFilter(value),
	},
	orderBy: {
		fileName: schema.mediaFiles.fileName,
		filePath: schema.mediaFiles.filePath,
		size: schema.mediaFiles.size,
		createdAt: schema.mediaFiles.createdAt,
		updatedAt: schema.mediaFiles.updatedAt,
		duration: schema.mediaFiles.duration,
		bitRate: schema.mediaFiles.bitRate,
		// The maintained height column + its id composite serve this sort on the index.
		resolution: schema.mediaFiles.defaultVideoHeight,
	},
	defaults: { sortBy: "createdAt", sortOrder: "desc" },
};

/** A probed video stream carries `color_range`, which is not part of the published create contract. */
export type MediaFileVideoStreamWrite = CreateMediaFile["videoStreams"][number] & { colorRange: string | null };

/** The audio-description flag lives on the stream row, outside the published create contract. */
export type MediaFileAudioStreamWrite = CreateMediaFile["audioStreams"][number] & { isVisualImpaired?: boolean | undefined };

/** The probed subtitle flags also live outside the published create contract. */
export type MediaFileSubtitleWrite = NonNullable<CreateMediaFile["subtitles"]>[number] & {
	machineTranslated?: boolean | undefined;
	foreignPartsOnly?: boolean | undefined;
	fps?: number | null | undefined;
};

export type MediaFileCreateData = Omit<CreateMediaFile, "videoStreams" | "audioStreams"> & {
	videoStreams: MediaFileVideoStreamWrite[];
	audioStreams: MediaFileAudioStreamWrite[];
	subtitles?: MediaFileSubtitleWrite[] | undefined;
};

export type TechnicalMediaFileData = Omit<
	Pick<
		CreateMediaFile,
		"formatName" | "duration" | "bitRate" | "source" | "edition" | "qualityTag" | "videoStreams" | "audioStreams" | "subtitles"
	>,
	"videoStreams" | "audioStreams" | "subtitles"
> & {
	videoStreams: MediaFileVideoStreamWrite[];
	audioStreams: MediaFileAudioStreamWrite[];
	subtitles?: MediaFileSubtitleWrite[] | undefined;
};
