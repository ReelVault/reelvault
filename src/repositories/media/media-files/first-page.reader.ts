import type { MediaFileWithRelation } from "@reelvault/sdk/common";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { buildOrderBy, buildWhereConditions, resolveSortOrder } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { applySorting, withTiebreaker } from "@/integrations/drizzle-orm/query/parsing/sorting.parser";
import type { ContentRatingPolicyFilter } from "@/repositories/catalog/metadata-filters.utils";
import { mediaFileQueryMap, mediaFiles, toWireMediaFileWithRelations } from "@/repositories/media/media-files.utils";
import { loadRelations } from "./queries.reader";

/**
 * The first `limit` media files of a title plus whether another page exists.
 * One lookahead row replaces the count statement a page total needs; the
 * where and order are built exactly as `findPage` builds its first page.
 * The lookahead row is sliced away before hydration, so it only proves
 * another page exists — a file dropped by hydration (missing library) keeps
 * the same place in the result it has on the paged read.
 */
export async function findFirstPageByMetadataId(
	metadataId: string,
	limit: number,
	contentRatingPolicy?: ContentRatingPolicyFilter,
): Promise<{ data: MediaFileWithRelation[]; hasMore: boolean }> {
	const where = buildWhereConditions({ metadataId, contentRatingPolicy }, mediaFileQueryMap.filters);
	const orderBy = buildOrderBy(undefined, mediaFileQueryMap.orderBy, mediaFileQueryMap.defaults);
	const tiebreakerOrder = resolveSortOrder(undefined, mediaFileQueryMap.defaults);
	const ordered = orderBy
		? withTiebreaker(orderBy, schema.mediaFiles.id, tiebreakerOrder)
		: applySorting(schema.mediaFiles.id, tiebreakerOrder);
	const rows = await mediaFiles.selectMany({ where, orderBy: ordered, limit: limit + 1 });
	const data = rows.slice(0, limit);
	const related = await loadRelations(data);

	const results: MediaFileWithRelation[] = [];
	for (const item of data) {
		const rel = related.get(item.id);
		if (!rel) continue;

		results.push(toWireMediaFileWithRelations({ ...item, ...rel }));
	}

	return { data: results, hasMore: rows.length > limit };
}
