import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { idColumn, nullableTableRef, tableRef, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { episodes } from "@/integrations/drizzle-orm/schemas/catalog/episodes.schema";
import { metadata } from "@/integrations/drizzle-orm/schemas/catalog/metadata.schema";
import { movies } from "@/integrations/drizzle-orm/schemas/catalog/movies.schema";
import { libraries } from "@/integrations/drizzle-orm/schemas/libraries/libraries.schema";

export const mediaFiles = sqliteTable(
	"media_files",
	{
		id: idColumn,
		libraryId: tableRef("library_id", () => libraries.id, { onDelete: "cascade" }),
		// A metadata record can be referenced by media files from multiple libraries.
		// Deleting one media file must never cascade into the shared metadata graph.
		metadataId: tableRef("metadata_id", () => metadata.id),
		movieId: nullableTableRef("movie_id", () => movies.id, { onDelete: "cascade" }),
		episodeId: nullableTableRef("episode_id", () => episodes.id, { onDelete: "cascade" }),

		filePath: text("file_path").notNull(),
		fileName: text("file_name").notNull(),
		formatName: text("format_name"),
		duration: integer("duration"),
		size: integer("file_size"),
		sourceMtimeMs: integer("source_mtime_ms"),
		bitRate: integer("bit_rate"),
		/**
		 * Height of the default video stream — or of the lowest-index stream when
		 * none is flagged default, or 0 with no video stream — maintained by the
		 * video-stream writers. The `resolution` sort reads this column (with the
		 * id tiebreaker index below) instead of evaluating that derivation as a
		 * correlated subquery per row.
		 */
		defaultVideoHeight: integer("default_video_height").notNull().default(0),

		source: text("source"),
		edition: text("edition"),
		qualityTag: text("quality_tag"),
		isDefault: integer("is_default", { mode: "boolean" }).notNull().default(false),
		isEnabled: integer("is_enabled", { mode: "boolean" }).notNull().default(true),

		...timestampColumns,
	},
	(t) => [
		// A multi-episode file (S01E01-E02) owns one row per covered episode, so
		// path uniqueness splits: plain paths stay unique for movies/unlinked rows,
		// episode rows are unique per (path, episode) pair.
		uniqueIndex("media_files_path_unlinked_unique")
			.on(t.filePath)
			.where(sql`${t.episodeId} IS NULL`),
		uniqueIndex("media_files_path_episode_unique")
			.on(t.filePath, t.episodeId)
			.where(sql`${t.episodeId} IS NOT NULL`),
		// The scanner's per-file existence probe filters only by path, which
		// implies neither partial predicate above; without this index every
		// lookup walks the whole table.
		index("media_files_file_path_idx").on(t.filePath),
		uniqueIndex("media_files_movie_default_unique")
			.on(t.movieId)
			.where(sql`${t.movieId} IS NOT NULL AND ${t.isDefault} = 1`),
		uniqueIndex("media_files_episode_default_unique")
			.on(t.episodeId)
			.where(sql`${t.episodeId} IS NOT NULL AND ${t.isDefault} = 1`),
		// The files page filters by libraryId and defaults to createdAt DESC (id
		// tiebreaker via media_files_created_at_id_idx below on the unfiltered
		// page); library-leading composites also serve the library FK cascade.
		// A replay that never lists one library's files sees no plan use this.
		index("media_files_library_created_idx").on(t.libraryId, t.createdAt),
		// Library list/stats aggregate `count(*)` and `sum(file_size)` per library;
		// this covering index keeps that cold query off the wide media_files rows.
		index("media_files_library_size_idx").on(t.libraryId, t.size),
		// Fallback only: the admin counters normally read the media_stats summary;
		// this covering index exists for the live aggregate that runs when that
		// summary row is absent, and reads only the four counted columns
		// (measured 10k inserts ~6% slower).
		index("media_files_admin_stats_idx").on(t.size, t.movieId, t.episodeId, t.qualityTag),
		// Scanner keyset (`WHERE library_id = ? AND id > ? ORDER BY id`) walks this
		// range instead of sorting a library page per poll.
		index("media_files_library_id_idx").on(t.libraryId, t.id),
		// (metadata_id, created_at) serves both plain metadata_id lookups and the
		// max(created_at) GROUP BY metadata_id scan in findRecentlyAddedByTypes.
		index("media_files_metadata_created_idx").on(t.metadataId, t.createdAt),
		index("media_files_movie_idx").on(t.movieId),
		index("media_files_episode_idx").on(t.episodeId),
		// sortBy=updatedAt prefix. Unlike the created_at/file_name sorts below it
		// carries no id column, so the tiebreaker still falls to a LAST-TERM temp
		// B-tree — used, but partial; do not delete it for looking unused in replays
		// that never request that sort.
		index("media_files_updated_at_idx").on(t.updatedAt),
		// The list pages append the id as an ORDER BY tiebreaker. These composites
		// cover both the created_at and file_name sorts (and their column prefixes),
		// so the sort column alone leaves the last term to a temp B-tree.
		index("media_files_created_at_id_idx").on(t.createdAt, t.id),
		index("media_files_file_name_id_idx").on(t.fileName, t.id),
		// sortBy=resolution + id tiebreaker over the maintained height column;
		// without it the page sorts on a correlated subquery in a temp B-tree.
		index("media_files_default_video_height_id_idx").on(t.defaultVideoHeight, t.id),
		// isDefault=1 and isEnabled=0 are rare-value filters. The broad
		// (created_at, id) index serves the common inverse filters, but these
		// partial indexes keep a rare page from walking it end to end.
		index("media_files_default_created_idx")
			.on(t.createdAt, t.id)
			.where(sql`${t.isDefault} = 1`),
		index("media_files_disabled_created_idx")
			.on(t.createdAt, t.id)
			.where(sql`${t.isEnabled} = 0`),
		// 1.4.0 metadata-list EXISTS probes and the files page sort: the probe
		// anchors on metadata_id and further restricts on duration/library, while
		// the page orders by duration or id within one metadata_id.
		index("media_files_metadata_duration_id_idx").on(t.metadataId, t.duration, t.id),
		index("media_files_metadata_library_id_idx").on(t.metadataId, t.libraryId, t.id),
		check("media_files_single_target_check", sql`(${t.movieId} IS NULL) <> (${t.episodeId} IS NULL)`),
		check(
			"media_files_numeric_values_check",
			sql`(${t.duration} IS NULL OR ${t.duration} >= 0)
					AND (${t.size} IS NULL OR ${t.size} >= 0)
					AND (${t.sourceMtimeMs} IS NULL OR ${t.sourceMtimeMs} >= 0)
					AND (${t.bitRate} IS NULL OR ${t.bitRate} >= 0)
					AND ${t.defaultVideoHeight} >= 0`,
		),
	],
);

export const mediaFileVideoStreams = sqliteTable(
	"media_file_video_streams",
	{
		mediaFileId: tableRef("media_file_id", () => mediaFiles.id, { onDelete: "cascade" }),

		index: integer("index").notNull(),
		codecName: text("codec_name").notNull(),
		codecLongName: text("codec_long_name"),
		profile: text("profile"),
		width: integer("width").notNull(),
		height: integer("height").notNull(),
		pixelFormat: text("pixel_format"),
		colorRange: text("color_range"),
		colorTransfer: text("color_transfer"),
		colorPrimaries: text("color_primaries"),
		colorSpace: text("color_space"),
		doviProfile: integer("dovi_profile"),
		frameRate: text("frame_rate"),
		bitRate: integer("bit_rate"),
		language: text("language"),
		title: text("title"),
		isDefault: integer("is_default", { mode: "boolean" }).notNull().default(false),
		isForced: integer("is_forced", { mode: "boolean" }).notNull().default(false),
	},
	(t) => [
		// The technical filters (codec, resolution, HDR) are EXISTS probes anchored
		// on media_file_id, which this PK already seeks; a file has one video
		// stream, so the residual value check costs nothing. The value-first
		// indexes that sat here (codec/height/color_transfer, file) served no
		// plan — every predicate goes through LOWER(column), which a plain-column
		// index cannot seek — and were dropped. If a value probe ever needs a
		// seek, the shape is an expression index on LOWER(column), not a plain one.
		primaryKey({ columns: [t.mediaFileId, t.index] }),
		check(
			"media_file_video_stream_values_check",
			sql`${t.index} >= 0
					AND ${t.width} > 0
					AND ${t.height} > 0
					AND (${t.bitRate} IS NULL OR ${t.bitRate} >= 0)`,
		),
	],
);

export const mediaFileAudioStreams = sqliteTable(
	"media_file_audio_streams",
	{
		mediaFileId: tableRef("media_file_id", () => mediaFiles.id, { onDelete: "cascade" }),

		index: integer("index").notNull(),
		codecName: text("codec_name").notNull(),
		codecLongName: text("codec_long_name"),
		channels: integer("channels").notNull(),
		channelLayout: text("channel_layout"),
		sampleRate: integer("sample_rate"),
		bitRate: integer("bit_rate"),
		language: text("language"),
		title: text("title"),
		isDefault: integer("is_default", { mode: "boolean" }).notNull().default(false),
		isForced: integer("is_forced", { mode: "boolean" }).notNull().default(false),
		isCommentary: integer("is_commentary", { mode: "boolean" }).notNull().default(false),
		isVisualImpaired: integer("is_visual_impaired", { mode: "boolean" }).notNull().default(false),
	},
	(t) => [
		// Codec/language probes are EXISTS probes anchored on media_file_id, which
		// this PK already seeks. The value-first codec/language indexes that sat
		// here served no plan — the predicates go through LOWER(column), which a
		// plain-column index cannot seek — and were dropped; see the video streams
		// table above.
		primaryKey({ columns: [t.mediaFileId, t.index] }),
		check(
			"media_file_audio_stream_values_check",
			sql`${t.index} >= 0
					AND ${t.channels} > 0
					AND (${t.sampleRate} IS NULL OR ${t.sampleRate} > 0)
					AND (${t.bitRate} IS NULL OR ${t.bitRate} >= 0)`,
		),
	],
);
