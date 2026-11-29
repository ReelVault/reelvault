import { PlaybackSessionSchema } from "@reelvault/sdk/common";
import { t } from "elysia";
import { ClampedNumeric } from "./common.schema";

/** Fields shared by an up-next item, a season-boundary neighbor and a progress summary. */
export const EpisodeSummarySchema = t.Object({
	episodeId: t.String(),
	mediaFileId: t.Nullable(t.String()),
	title: t.Nullable(t.String()),
	seasonNumber: t.Integer(),
	episodeNumber: t.Integer(),
	available: t.Boolean(),
	resumePositionSeconds: t.Nullable(t.Number({ minimum: 0 })),
});

export const UpNextReasonSchema = t.Union([t.Literal("resume"), t.Literal("unwatched"), t.Literal("next_episode"), t.Literal("rewatch")]);

/** Next Up shows 3–5 episodes; a request outside that range is clamped. */
export const UpNextQuerySchema = t.Object({
	limit: t.Optional(ClampedNumeric(3, 5, { default: 5 })),
});

export const UpNextResponseSchema = t.Object({
	data: t.Array(t.Composite([EpisodeSummarySchema, t.Object({ reason: UpNextReasonSchema })])),
});

/** The player's "X z N" position, cached with the idempotent session creation result. */
export const SessionQueueSchema = t.Object({
	position: t.Integer({ minimum: 1 }),
	total: t.Integer({ minimum: 1 }),
});

export const SessionQueueResponseSchema = t.Composite([PlaybackSessionSchema, t.Object({ queue: SessionQueueSchema })]);

export const EpisodeNeighborsResponseSchema = t.Object({
	metadataId: t.String(),
	episodeId: t.String(),
	previous: t.Nullable(EpisodeSummarySchema),
	next: t.Nullable(EpisodeSummarySchema),
});

export const SeriesProgressResponseSchema = t.Object({
	metadataId: t.String(),
	watched: t.Integer({ minimum: 0 }),
	total: t.Integer({ minimum: 0 }),
	percent: t.Integer({ minimum: 0, maximum: 100 }),
	nextEpisode: t.Nullable(EpisodeSummarySchema),
	lastWatchedEpisode: t.Nullable(EpisodeSummarySchema),
});
