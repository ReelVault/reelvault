import {
	CreateLibrarySchema,
	LibraryDetailSchema,
	LibraryFiltersSchema,
	LibraryWithRelationsSchema,
	UpdateLibrarySchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";

/** The SDK contracts only know movies and TV shows; this server also accepts local videos. */
const LocalLibraryTypeSchema = t.Union([t.Literal("movies"), t.Literal("tv_shows"), t.Literal("local_videos")]);

export const LocalCreateLibrarySchema = t.Object({ ...CreateLibrarySchema.properties, type: LocalLibraryTypeSchema });

export const LocalUpdateLibrarySchema = t.Object({ ...UpdateLibrarySchema.properties, type: t.Optional(LocalLibraryTypeSchema) });

export const LocalLibraryFiltersSchema = t.Object({ ...LibraryFiltersSchema.properties, type: t.Optional(LocalLibraryTypeSchema) });

export const LocalLibraryWithRelationsSchema = t.Object({
	...LibraryWithRelationsSchema.properties,
	type: LocalLibraryTypeSchema,
});

export const LocalLibraryDetailSchema = t.Object({
	...LibraryDetailSchema.properties,
	type: LocalLibraryTypeSchema,
	siblings: t.Optional(t.Array(LocalLibraryWithRelationsSchema)),
});
