import { MetadataNewContentFieldsSchema, MetadataSchema, MetadataWithRelationSchema } from "@reelvault/sdk/common";
import { t } from "elysia";

/** The SDK owns both the metadata base and its optional new-content call-out fields. */
export const metadataWithContentRatingSchema = t.Composite([MetadataSchema, MetadataNewContentFieldsSchema]);
export const metadataWithRelationAndContentRatingSchema = t.Composite([MetadataWithRelationSchema, MetadataNewContentFieldsSchema]);
