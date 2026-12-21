import { sql } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";

/** ISO-year probe over `metadata.releaseDate`, shared by the facets, grouping and filter-options readers so their year and decade buckets cannot drift. */
export const metadataReleaseYear = sql`case when ${schema.metadata.releaseDate} glob '[0-9][0-9][0-9][0-9]-*' then cast(substr(${schema.metadata.releaseDate}, 1, 4) as integer) end`;

export const metadataDecadeOfRelease = sql`${metadataReleaseYear} / 10 * 10`;
