import { index } from "drizzle-orm/sqlite-core";

import { metadata } from "@/integrations/drizzle-orm/schemas/catalog/metadata.schema";
import { createProfileMetadataLink } from "@/integrations/drizzle-orm/utils/junction.utils";

import { profiles } from "./profiles.schema";

export const watchlist = createProfileMetadataLink(
	"watchlist",
	{ profileId: () => profiles.id, metadataId: () => metadata.id },
	{},
	// Metadata-only lookups (delete/merge by metadata id) need a leading
	// metadata index; user_ratings relies on its metadata composite instead.
	(t) => [index("watchlist_metadata_idx").on(t.metadataId)],
);
