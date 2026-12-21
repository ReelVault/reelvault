import { sql } from "drizzle-orm";
import { check, index, integer, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { DOWNLOAD_QUALITIES, DOWNLOAD_STATUSES } from "@/integrations/drizzle-orm/constants/downloads.constants";
import { profileMediaFileRefs, timestampColumns } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { mediaFiles } from "@/integrations/drizzle-orm/schemas/media/media-files.schema";
import { profiles } from "@/integrations/drizzle-orm/schemas/users/profiles.schema";

export const downloads = sqliteTable(
	"downloads",
	{
		...profileMediaFileRefs({ profileId: () => profiles.id, mediaFileId: () => mediaFiles.id }),

		quality: text("quality", { enum: DOWNLOAD_QUALITIES }).notNull().default("720p-mobile"),
		status: text("status", { enum: DOWNLOAD_STATUSES }).notNull().default("pending"),
		progressPercent: real("progress_percent").notNull().default(0),
		sizeBytes: integer("size_bytes"),
		fileName: text("file_name"),
		errorText: text("error_text"),

		...timestampColumns,
	},
	(t) => [
		// size_bytes last makes the quota SUM (`storageUsedByProfile`, the insert
		// lock) covering; the leftmost (profile_id, status) prefix still serves
		// the pending/processing counts and the claim subquery.
		index("downloads_profile_status_idx").on(t.profileId, t.status, t.sizeBytes),
		// The profile page filters by profile, orders by created_at and appends id
		// as the tiebreaker; without the id the second ORDER BY term sorts.
		index("downloads_profile_created_id_idx").on(t.profileId, t.createdAt, t.id),
		// The global/admin list orders by created_at with the id tiebreaker and
		// carries no profile predicate, so the profile composite cannot serve it.
		index("downloads_created_id_idx").on(t.createdAt, t.id),
		// The only FK without an index: every media-file delete cascaded through a
		// full downloads scan. created_at second serves the per-file list sort.
		index("downloads_media_file_created_idx").on(t.mediaFileId, t.createdAt),
		// Global retention sweep (`findExpired`) filters status + updatedAt without a profile.
		index("downloads_status_updated_idx").on(t.status, t.updatedAt),
		// One waiting/running download per profile and file: a second active row
		// would transcode the same source twice for the same profile.
		uniqueIndex("downloads_profile_media_active_unique")
			.on(t.profileId, t.mediaFileId)
			.where(sql`${t.status} IN ('pending', 'processing')`),
		// One waiting/running download per file and quality across profiles: a
		// second run would write the artifact the first one is producing.
		uniqueIndex("downloads_media_quality_active_unique")
			.on(t.mediaFileId, t.quality)
			.where(sql`${t.status} IN ('pending', 'processing')`),
		check("downloads_progress_check", sql`${t.progressPercent} >= 0 AND ${t.progressPercent} <= 100`),
	],
);
