import { PageResponseSchema } from "@reelvault/sdk/common";
import { t } from "elysia";
import { paginationQueryFields } from "./common.schema";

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
