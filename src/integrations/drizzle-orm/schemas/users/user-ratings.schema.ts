import { sql } from "drizzle-orm";
import { check, index, integer, real } from "drizzle-orm/sqlite-core";
import { metadata } from "@/integrations/drizzle-orm/schemas/catalog/metadata.schema";
import { createProfileMetadataLink } from "@/integrations/drizzle-orm/utils/junction.utils";
import { profiles } from "./profiles.schema";

export const userRatings = createProfileMetadataLink(
	"user_ratings",
	{ profileId: () => profiles.id, metadataId: () => metadata.id },
	{
		rating: integer("rating").notNull(), // 0 = dislike, 1 = like, 2 = love
		/** The exact 0–10 value a plugin wrote, alongside its derived `rating` bucket. */
		ratingValue: real("rating_value"),
	},
	(t) => [
		// The 1.4.0 liked/disliked/unrated probe anchors on metadata_id and the
		// viewer profile, then restricts on the rating value.
		index("user_ratings_metadata_profile_rating_idx").on(t.metadataId, t.profileId, t.rating),
		check("user_ratings_value_check", sql`${t.rating} BETWEEN 0 AND 2`),
	],
);
