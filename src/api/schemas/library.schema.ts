import {
	CreateLibrarySchema,
	LibraryDetailSchema,
	LibraryFiltersSchema,
	LibraryWithRelationsSchema,
	UpdateLibrarySchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";
import { SCAN_TIMEOUT_MAX_MINUTES, SCAN_TIMEOUT_MIN_MINUTES } from "@/config/server/server.constants";

/** The SDK contracts only know movies and TV shows; this server also accepts local videos. */
const LocalLibraryTypeSchema = t.Union([t.Literal("movies"), t.Literal("tv_shows"), t.Literal("local_videos")]);

/** Null or 0 means the server default; positive minutes cap one library's scan. */
const ScanTimeoutMinutesSchema = t.Union([t.Integer({ minimum: SCAN_TIMEOUT_MIN_MINUTES, maximum: SCAN_TIMEOUT_MAX_MINUTES }), t.Null()]);

export const LocalCreateLibrarySchema = t.Object({
	...CreateLibrarySchema.properties,
	type: LocalLibraryTypeSchema,
	scanTimeoutMinutes: t.Optional(ScanTimeoutMinutesSchema),
});

export const LocalUpdateLibrarySchema = t.Object({
	...UpdateLibrarySchema.properties,
	type: t.Optional(LocalLibraryTypeSchema),
	scanTimeoutMinutes: t.Optional(ScanTimeoutMinutesSchema),
});

export const LocalLibraryFiltersSchema = t.Object({ ...LibraryFiltersSchema.properties, type: t.Optional(LocalLibraryTypeSchema) });

export const LocalLibraryWithRelationsSchema = t.Object({
	...LibraryWithRelationsSchema.properties,
	type: LocalLibraryTypeSchema,
	scanTimeoutMinutes: ScanTimeoutMinutesSchema,
});

export const LocalLibraryDetailSchema = t.Object({
	...LibraryDetailSchema.properties,
	type: LocalLibraryTypeSchema,
	scanTimeoutMinutes: ScanTimeoutMinutesSchema,
	siblings: t.Optional(t.Array(LocalLibraryWithRelationsSchema)),
});
