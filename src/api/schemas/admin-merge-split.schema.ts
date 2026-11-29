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

export const MetadataSplitBodySchema = t.Object({
	mode: t.Union([t.Literal("library"), t.Literal("folder")]),
	pathPrefix: t.Optional(t.String({ minLength: 1 })),
});

const SplitGroupSchema = t.Object({
	key: t.String(),
	label: t.String(),
	grouping: t.Union([t.Literal("library"), t.Literal("provider"), t.Literal("folder")]),
	title: t.String(),
	fileIds: t.Array(t.String()),
	providerIds: t.Record(t.String(), t.String()),
	keepsOriginal: t.Boolean(),
});

const SplitConflictSchema = t.Object({
	groupKey: t.String(),
	kind: t.Union([t.Literal("shared_season"), t.Literal("title_suffixed")]),
	detail: t.String(),
	resolution: t.Union([t.Literal("kept_on_original"), t.Literal("suffixed")]),
});

const SplitCountsSchema = t.Object({
	groupsFound: t.Integer(),
	groupsCreated: t.Integer(),
	mediaFilesMoved: t.Integer(),
	mediaFilesKept: t.Integer(),
	seasonsMoved: t.Integer(),
	episodesMoved: t.Integer(),
	moviesCreated: t.Integer(),
	collectionsCopied: t.Integer(),
	providerRatingsCopied: t.Integer(),
	watchlistCopied: t.Integer(),
	userRatingsCopied: t.Integer(),
	progressMoved: t.Integer(),
	historyMoved: t.Integer(),
	providerIdsCreated: t.Integer(),
});

export const MetadataSplitPreviewSchema = t.Object({
	dryRun: t.Literal(true),
	metadataId: t.String(),
	mode: t.Union([t.Literal("library"), t.Literal("folder")]),
	summary: t.String(),
	counts: SplitCountsSchema,
	groups: t.Array(SplitGroupSchema),
	conflicts: t.Array(SplitConflictSchema),
});

export const MetadataSplitResultSchema = t.Object({
	applied: t.Literal(true),
	metadataId: t.String(),
	mode: t.Union([t.Literal("library"), t.Literal("folder")]),
	summary: t.String(),
	counts: SplitCountsSchema,
	groups: t.Array(SplitGroupSchema),
	newMetadataIds: t.Array(t.String()),
	conflicts: t.Array(SplitConflictSchema),
});
