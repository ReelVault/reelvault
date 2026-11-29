import { t } from "elysia";

export const SeriesProgressTransferBodySchema = t.Object({
	sourceProfileId: t.String({ minLength: 1 }),
	targetProfileId: t.String({ minLength: 1 }),
	metadataId: t.String({ minLength: 1 }),
	mode: t.Union([t.Literal("copy"), t.Literal("move")]),
});

const CountsSchema = t.Object({
	progressCopied: t.Integer(),
	progressUpdated: t.Integer(),
	progressSkipped: t.Integer(),
	historyCopied: t.Integer(),
	historyUpdated: t.Integer(),
	historySkipped: t.Integer(),
	sourceProgressDeleted: t.Integer(),
	sourceHistoryDeleted: t.Integer(),
});

const CollisionRuleSchema = t.Literal("newest_watched_at_wins");

export const SeriesProgressTransferPreviewSchema = t.Object({
	sourceProfileId: t.String(),
	targetProfileId: t.String(),
	metadataId: t.String(),
	mode: t.Union([t.Literal("copy"), t.Literal("move")]),
	collisionRule: CollisionRuleSchema,
	dryRun: t.Literal(true),
	counts: CountsSchema,
});

export const SeriesProgressTransferResultSchema = t.Object({
	sourceProfileId: t.String(),
	targetProfileId: t.String(),
	metadataId: t.String(),
	mode: t.Union([t.Literal("copy"), t.Literal("move")]),
	collisionRule: CollisionRuleSchema,
	applied: t.Literal(true),
	counts: CountsSchema,
});
