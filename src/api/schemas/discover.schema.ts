import { DiscoverResponseSchema, MetadataWithRelationSchema, PageResponseSchema } from "@reelvault/sdk/common";
import { t } from "elysia";
import { ClampedNumeric, paginationQueryFields } from "./common.schema";
import { MetadataNewContentFieldsSchema } from "./metadata-write-fields.schema";

const DATE_ONLY = String.raw`^\d{4}-\d{2}-\d{2}$`;

/** The card shared by the upcoming calendar and the random pick. */
export const DiscoverCardSchema = t.Object({
	id: t.String(),
	type: t.Union([t.Literal("movie"), t.Literal("episode")]),
	title: t.String(),
	subtitle: t.Nullable(t.String()),
	imagePath: t.Nullable(t.String()),
	year: t.Nullable(t.Integer()),
	airDate: t.Nullable(t.String()),
	seasonNumber: t.Nullable(t.Integer()),
	episodeNumber: t.Nullable(t.Integer()),
	absoluteNumber: t.Nullable(t.Integer()),
	available: t.Boolean(),
});

export const UpcomingQuerySchema = t.Object({
	from: t.Optional(t.String({ pattern: DATE_ONLY, maxLength: 10 })),
	to: t.Optional(t.String({ pattern: DATE_ONLY, maxLength: 10 })),
	libraryId: t.Optional(t.String({ minLength: 1, maxLength: 256 })),
	type: t.Optional(t.Union([t.Literal("movie"), t.Literal("episode"), t.Literal("any")])),
	...paginationQueryFields({ defaultLimit: 20, maxLimit: 50 }),
});

export const UpcomingPageSchema = PageResponseSchema(DiscoverCardSchema);

export const RandomPickQuerySchema = t.Object({
	type: t.Optional(t.Union([t.Literal("movie"), t.Literal("episode"), t.Literal("any")])),
	unwatched: t.Optional(t.Boolean()),
	libraryId: t.Optional(t.String({ minLength: 1, maxLength: 256 })),
	genreId: t.Optional(t.String({ minLength: 1, maxLength: 256 })),
});

export const RandomPickSchema = t.Composite([
	DiscoverCardSchema,
	t.Object({
		reason: t.Union([t.Literal("random"), t.Literal("unwatched")]),
		source: t.Literal("library"),
	}),
]);

/** Discover cards share the metadata row plus the host-owned new-content fields. */
export const DiscoverMetadataSchema = t.Composite([MetadataWithRelationSchema, MetadataNewContentFieldsSchema]);

/**
 * The SDK Discover contract predates the new-content fields, and response
 * validation drops properties a model does not declare. This host model keeps
 * `latestMediaCreatedAt` and `newContent` on every section so the card call-outs
 * work on recommendations, trending and recently added alike.
 */
export const DiscoverResponseWithNewContentSchema = t.Object({
	...DiscoverResponseSchema.properties,
	recentlyAddedMovies: t.Array(DiscoverMetadataSchema),
	recentlyAddedShows: t.Array(DiscoverMetadataSchema),
	recommendations: t.Array(DiscoverMetadataSchema),
	recommendedMovies: t.Optional(t.Array(DiscoverMetadataSchema)),
	recommendedShows: t.Optional(t.Array(DiscoverMetadataSchema)),
	trending: t.Array(DiscoverMetadataSchema),
});

export const Top10WindowSchema = t.Union([t.Literal("week"), t.Literal("month")]);

export const Top10QuerySchema = t.Object({
	window: t.Optional(Top10WindowSchema),
	type: t.Optional(t.Union([t.Literal("movie"), t.Literal("tv_show")])),
	limit: t.Optional(ClampedNumeric(1, 50, { default: 10 })),
});

/** The server-wide ranking. Each item carries a normal metadata card with its relations. */
export const Top10ResponseSchema = t.Object({
	window: Top10WindowSchema,
	since: t.Date(),
	generatedAt: t.Date(),
	items: t.Array(
		t.Object({
			rank: t.Integer({ minimum: 1 }),
			plays: t.Integer({ minimum: 1 }),
			metadata: DiscoverMetadataSchema,
		}),
	),
});
