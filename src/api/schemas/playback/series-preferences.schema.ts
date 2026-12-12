import {
	CollectionWithRelationsSchema,
	MetadataDetailsViewResponseSchema,
	MetadataWithRelationSchema,
	ProjectedResponseSchema,
	SmartPlayResponseSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";
import { metadataWithRelationAndContentRatingSchema } from "@/api/schemas/catalog/metadata-write-fields.schema";

/** Smart play keeps its SDK shape and adds the title's specials count. */
export const SmartPlayWithSpecialsResponseSchema = t.Composite([SmartPlayResponseSchema, t.Object({ specialsCount: t.Integer() })]);

export const DetailsViewWithSpecialsResponseSchema = t.Composite([
	t.Omit(MetadataDetailsViewResponseSchema, ["metadata"]),
	t.Object({
		metadata: metadataWithRelationAndContentRatingSchema,
		specialsCount: t.Integer(),
		// Opt-in related sections; omitted from the default response.
		similar: t.Optional(t.Array(ProjectedResponseSchema(MetadataWithRelationSchema))),
		collection: t.Optional(t.Union([ProjectedResponseSchema(CollectionWithRelationsSchema), t.Null()])),
	}),
]);
