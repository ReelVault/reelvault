import { MetadataPlaybackProgressSchema, UserRatingSchema } from "@reelvault/sdk/common";
import { t } from "elysia";

/** Additive response fields served before the SDK contract carries the 0–10 scale. */
const ratingValueField = t.Optional(t.Nullable(t.Number()));

export const UserRatingWithValueSchema = t.Composite([UserRatingSchema, t.Object({ ratingValue: ratingValueField })]);
export const MetadataPlaybackProgressWithRatingSchema = t.Composite([
	MetadataPlaybackProgressSchema,
	t.Object({ ratingValue: ratingValueField }),
]);

/** Additive request fields: an exact value, a like bucket, or a consistent pair. */
const RatingScaleBodyFields = {
	rating: t.Optional(t.Numeric({ minimum: 0, maximum: 2 })),
	ratingValue: t.Optional(t.Nullable(t.Numeric({ minimum: 0, maximum: 10 }))),
};
export const CreateUserRatingWithValueSchema = t.Object({ metadataId: t.String(), ...RatingScaleBodyFields });
export const UpdateUserRatingWithValueSchema = t.Object(RatingScaleBodyFields);
