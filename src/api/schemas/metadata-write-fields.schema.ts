import { MetadataSchema, MetadataWithRelationSchema } from "@reelvault/sdk/common";
import type { TObject } from "@sinclair/typebox";
import { t } from "elysia";

/**
 * `contentRating` lives in its own catalog column but is not in the SDK DTO
 * contracts yet. These schemas add it without changing the shared package.
 */
function withContentRating<TSchema extends TObject>(schema: TSchema) {
	return t.Composite([schema, t.Object({ contentRating: t.Optional(t.Nullable(t.String())) })]);
}

export const metadataWithContentRatingSchema = withContentRating(MetadataSchema);
export const metadataWithRelationAndContentRatingSchema = withContentRating(MetadataWithRelationSchema);
