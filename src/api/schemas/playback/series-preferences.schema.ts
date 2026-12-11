import {
	CollectionWithRelationsSchema,
	MetadataDetailsViewResponseSchema,
	MetadataWithRelationSchema,
	ProjectedResponseSchema,
	SmartPlayResponseSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";
import { metadataWithRelationAndContentRatingSchema } from "@/api/schemas/catalog/metadata-write-fields.schema";

/** The three policies a profile can pick for a series' specials. */
export const SpecialsPolicySchema = t.Union([t.Literal("separate"), t.Literal("seasonZero"), t.Literal("hidden")]);

export const SeriesSpecialsResponseSchema = t.Object({
	metadataId: t.String(),
	specialsPolicy: SpecialsPolicySchema,
	specialsCount: t.Integer(),
});

/** The four episode orders a profile can pick for one series. */
export const EpisodeOrderModeSchema = t.Union([t.Literal("airing"), t.Literal("dvd"), t.Literal("absolute"), t.Literal("manual")]);

/** A manual order needs explicit ids; other modes ignore them. */
export const EpisodeOrderBodySchema = t.Object({
	mode: EpisodeOrderModeSchema,
	episodeIds: t.Optional(t.Array(t.String({ minLength: 1 }), { maxItems: 500 })),
});

export const SeriesEpisodeOrderResponseSchema = t.Object({
	metadataId: t.String(),
	mode: EpisodeOrderModeSchema,
	episodeIds: t.Array(t.String()),
	manualEpisodeIds: t.Array(t.String()),
});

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
