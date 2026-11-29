import { MetadataSchema, MetadataWithRelationSchema } from "@reelvault/sdk/common";
import type { TObject } from "@sinclair/typebox";
import { t } from "elysia";

/**
 * Host-owned fields that are not in the SDK DTO contracts yet. They stay
 * optional so clients built against the older contract remain valid.
 */
export const MetadataNewContentFieldsSchema = t.Object({
	/** ISO timestamp of the newest media file; null when the title has no media. */
	latestMediaCreatedAt: t.Optional(t.Nullable(t.String())),
	/** `"title"` for a newly added title, `"episodes"` for new media on an existing title. */
	newContent: t.Optional(t.Union([t.Literal("title"), t.Literal("episodes"), t.Null()])),
});

function withHostFields<TSchema extends TObject>(schema: TSchema) {
	return t.Composite([schema, t.Object({ contentRating: t.Optional(t.Nullable(t.String())) }), MetadataNewContentFieldsSchema]);
}

export const metadataWithContentRatingSchema = withHostFields(MetadataSchema);
export const metadataWithRelationAndContentRatingSchema = withHostFields(MetadataWithRelationSchema);
