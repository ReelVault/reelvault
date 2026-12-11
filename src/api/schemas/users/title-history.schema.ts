import { PaginatedResponseSchema } from "@reelvault/sdk/common";
import { t } from "elysia";
import { paginationQueryFields } from "@/api/schemas/common/common.schema";

/** A viewing on the title page; `season`/`episode` are null unless episodes are requested. */
export const titleHistoryEntrySchema = t.Object({
	id: t.String(),
	source: t.Union([t.Literal("history"), t.Literal("event")]),
	watchedAt: t.String({ format: "date-time" }),
	position: t.Nullable(t.Integer()),
	duration: t.Nullable(t.Integer()),
	completed: t.Boolean(),
	season: t.Nullable(t.Integer()),
	episode: t.Nullable(t.Integer()),
});

/** One bounded page of viewings with the title's counters. */
export const titleHistoryResponseSchema = t.Composite([
	PaginatedResponseSchema(titleHistoryEntrySchema),
	t.Object({
		playCount: t.Integer(),
		firstPlayedAt: t.Nullable(t.String({ format: "date-time" })),
		lastPlayedAt: t.Nullable(t.String({ format: "date-time" })),
	}),
]);

export const titleHistoryQuerySchema = t.Object({
	...paginationQueryFields({ maxLimit: 50, defaultLimit: 20 }),
	from: t.Optional(t.String({ maxLength: 64 })),
	to: t.Optional(t.String({ maxLength: 64 })),
	includeEpisodes: t.Optional(t.Boolean()),
});

export const manualViewingBodySchema = t.Object({
	mediaFileId: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
	episodeId: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
	watchedAt: t.Optional(t.String({ minLength: 4, maxLength: 64 })),
});
