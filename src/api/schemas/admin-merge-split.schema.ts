import { t } from "elysia";

export const MetadataMergeBodySchema = t.Object({
	sourceIds: t.Array(t.String({ minLength: 1 }), { minItems: 1, maxItems: 20 }),
});

const ConflictKindSchema = t.Union([
	t.Literal("episode_numbering"),
	t.Literal("external_id"),
	t.Literal("provider_link"),
	t.Literal("collection"),
	t.Literal("provider_rating"),
	t.Literal("watchlist"),
	t.Literal("user_rating"),
]);

const MergeConflictSchema = t.Object({
	sourceId: t.String(),
	kind: ConflictKindSchema,
	detail: t.String(),
	resolution: t.Union([t.Literal("reject"), t.Literal("target_wins")]),
});

const MergeCountsSchema = t.Object({
	sourcesProcessed: t.Integer(),
	sourcesDeleted: t.Integer(),
	mediaFilesMoved: t.Integer(),
	seasonsTransferred: t.Integer(),
	episodesTransferred: t.Integer(),
	episodesDeduplicated: t.Integer(),
	externalIdsMoved: t.Integer(),
	externalIdsSkipped: t.Integer(),
	providerLinksMoved: t.Integer(),
	providerLinksSkipped: t.Integer(),
	collectionsMoved: t.Integer(),
	collectionsSkipped: t.Integer(),
	providerRatingsMoved: t.Integer(),
	providerRatingsSkipped: t.Integer(),
	watchlistMoved: t.Integer(),
	watchlistSkipped: t.Integer(),
	userRatingsMoved: t.Integer(),
	userRatingsSkipped: t.Integer(),
	progressMoved: t.Integer(),
	historyMoved: t.Integer(),
});

export const MetadataMergePreviewSchema = t.Object({
	dryRun: t.Literal(true),
	targetId: t.String(),
	targetTitle: t.String(),
	sourceIds: t.Array(t.String()),
	summary: t.String(),
	counts: MergeCountsSchema,
	conflicts: t.Array(MergeConflictSchema),
});

export const MetadataMergeResultSchema = t.Object({
	applied: t.Literal(true),
	targetId: t.String(),
	sourceIds: t.Array(t.String()),
	summary: t.String(),
	counts: MergeCountsSchema,
	conflicts: t.Array(MergeConflictSchema),
});
