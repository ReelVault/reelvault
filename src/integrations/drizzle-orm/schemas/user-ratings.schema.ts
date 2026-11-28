import { sql } from "drizzle-orm";
import { check, index, integer } from "drizzle-orm/sqlite-core";
import { createProfileMetadataLink } from "@/integrations/drizzle-orm/utils/junction.utils";
import { metadata } from "./metadata.schema";
import { profiles } from "./profiles.schema";

export const userRatings = createProfileMetadataLink(
	"user_ratings",
	{ profileId: () => profiles.id, metadataId: () => metadata.id },
	{ rating: integer("rating").notNull() }, // e.g., 1-10 or 1 for like, 0 for dislike
	(t) => [
		// The 1.4.0 liked/disliked/unrated probe anchors on metadata_id and the
		// viewer profile, then restricts on the rating value.
		index("user_ratings_metadata_profile_rating_idx").on(t.metadataId, t.profileId, t.rating),
		check("user_ratings_value_check", sql`${t.rating} BETWEEN 0 AND 2`),
	],
);
