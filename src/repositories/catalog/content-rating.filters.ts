import { eq, inArray, isNull, or, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

import { schema } from "@/integrations/drizzle-orm/database.schema";

/**
 * A viewer's content-rating ceiling, resolved from the stored profile policy;
 * it is never a client-supplied list filter, so a `fields` or `limit` query
 * cannot opt out of it.
 */
export interface ContentRatingPolicyFilter {
	allowedRatings: readonly string[];
	includeUnrated: boolean;
}

/**
 * Every character ECMAScript `String.prototype.trim` removes: WhiteSpace and
 * LineTerminator. SQLite's one-argument `trim` strips only spaces, so the SQL
 * predicate must name this set to mirror `isRatingAllowed` exactly.
 */
const JS_TRIM_CHARACTERS =
	" \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

/**
 * Applied explicitly by the list and facet readers; deliberately not a public filter key.
 *
 * The stored rating is compared by its trimmed value, matching `isRatingAllowed`:
 * a padded `" PG "` passes a list that names `"PG"`, and a whitespace-only rating
 * counts as unrated. The policy's own values are compared verbatim — that is what
 * the in-memory decision does with the set it is handed.
 */
export function buildContentRatingPolicyFilter(value: ContentRatingPolicyFilter): SQL {
	return buildContentRatingPolicyFilterFor(schema.metadata.contentRating, value);
}

/** {@link buildContentRatingPolicyFilter} over any metadata rating column (a joined movie or show rating). */
export function buildContentRatingPolicyFilterFor(ratingColumn: SQLiteColumn, value: ContentRatingPolicyFilter): SQL {
	const rating = sql`trim(${ratingColumn}, ${JS_TRIM_CHARACTERS})`;
	const allowed = value.allowedRatings.length === 0 ? sql`0 = 1` : inArray(rating, [...value.allowedRatings]);
	if (!value.includeUnrated) return allowed;

	return or(allowed, isNull(ratingColumn), eq(rating, "")) ?? sql`1 = 0`;
}
