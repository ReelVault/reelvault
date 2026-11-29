import { MetadataDetailsViewResponseSchema, SmartPlayResponseSchema } from "@reelvault/sdk/common";
import { t } from "elysia";

/** The three policies a profile can pick for a series' specials. */
export const SpecialsPolicySchema = t.Union([t.Literal("separate"), t.Literal("seasonZero"), t.Literal("hidden")]);

export const SeriesSpecialsResponseSchema = t.Object({
	metadataId: t.String(),
	specialsPolicy: SpecialsPolicySchema,
	specialsCount: t.Integer(),
});

/** Smart play keeps its SDK shape and adds the title's specials count. */
export const SmartPlayWithSpecialsResponseSchema = t.Composite([SmartPlayResponseSchema, t.Object({ specialsCount: t.Integer() })]);

export const DetailsViewWithSpecialsResponseSchema = t.Composite([
	MetadataDetailsViewResponseSchema,
	t.Object({ specialsCount: t.Integer() }),
]);
