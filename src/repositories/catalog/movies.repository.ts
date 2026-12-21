import type {
	CursorQuery as CursorPaginationQuery,
	FieldsQuery,
	MovieFilters,
	MovieSorting,
	MovieWithRelations,
	PaginationQuery,
	SelectFields,
} from "@reelvault/sdk/common";
import { eq, ne } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { excludedColumn } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { applyFields, applyFieldsToPartialRow, includesField } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { filterEquals } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import type { QueryMap } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { selectManyWithFields } from "@/integrations/drizzle-orm/query/table-access/field-projection.utils";
import { type FindManyPageResult, findPageWithQueryMap } from "@/integrations/drizzle-orm/query/table-access/reads.reader";
import { defineRepository, defineTableAccess } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import type { ProjectedSelectParams } from "@/integrations/drizzle-orm/query/table-access/table-access.types";
import { upsertByStableKeyIdentity } from "@/integrations/drizzle-orm/query/upsert-by-identity.writer";
import { findManyWithMediaFiles } from "@/integrations/drizzle-orm/utils/media-file-projection.builder";
import { createChildStableKey } from "@/integrations/drizzle-orm/utils/stable-key.utils";
import { serializeFullRowDates, serializeRowDates, toWireMediaFile } from "@/repositories/shared/wire-serialization.utils";

const movies = defineTableAccess("movies", {
	primaryKeyColumn: "id",
});

const movieQueryMap: QueryMap<MovieFilters, MovieSorting> = {
	filters: { metadataId: (value: string) => filterEquals(schema.movies.metadataId, value) },
	orderBy: { createdAt: schema.movies.createdAt, updatedAt: schema.movies.updatedAt },
	defaults: { sortBy: "createdAt", sortOrder: "desc" },
};

const overrides = {
	async findPage<F extends string>(query?: PaginationQuery & CursorPaginationQuery & FieldsQuery<F> & MovieFilters & MovieSorting) {
		return await findPageWithQueryMap({
			access: movies,
			queryMap: movieQueryMap,
			query,
			findMany: (params) => loadMovies(params),
		});
	},

	async findOrCreateByMetadataId({
		metadataId,
		metadataStableKey,
		tx,
	}: {
		metadataId: string;
		metadataStableKey?: string | null | undefined;
		tx?: DatabaseTransaction | undefined;
	}) {
		const stableKey = createChildStableKey({
			namespace: "movie",
			parentNamespace: "metadata",
			parentId: metadataId,
			parentStableKey: metadataStableKey,
		});

		return await upsertByStableKeyIdentity(movies, {
			stableKey,
			values: { metadataId, stableKey },
			identityWhere: eq(movies.table.metadataId, metadataId),
			set: { metadataId: excludedColumn(movies.table.metadataId) },
			setWhere: ne(movies.table.metadataId, excludedColumn(movies.table.metadataId)),
			reconcileValues: { stableKey },
			tx,
		});
	},

	async findMany<F extends string>(params: ProjectedSelectParams<F>): Promise<Array<SelectFields<MovieWithRelations, F>>> {
		const result = await loadMovies(params);

		return result.rows;
	},
};

/**
 * Shared movies page loader for `findMany` and the paged `findPage`. On a
 * cursor page (`pageLimit` set, `limit` carrying the lookahead row) the raw
 * rows are sliced to the page before media files load, so the lookahead
 * movie's files are never fetched or projected.
 */

async function loadMovies<F extends string>({
	fields,
	where,
	orderBy,
	limit,
	offset,
	tx,
	pageLimit,
}: ProjectedSelectParams<F> & { pageLimit?: number | undefined }): Promise<FindManyPageResult<SelectFields<MovieWithRelations, F>>> {
	const data = await selectManyWithFields(movies, { fields, required: ["id"], where, orderBy, limit, offset, tx });
	const hasMore = pageLimit !== undefined && data.length > pageLimit;
	const pageData = pageLimit === undefined ? data : data.slice(0, pageLimit);
	if (fields?.fields.length && !includesField(fields, "mediaFiles")) {
		return { rows: pageData.map((item) => applyFieldsToPartialRow<MovieWithRelations, F>(serializeRowDates(item), fields)), hasMore };
	}

	const rows = await findManyWithMediaFiles(pageData, { fields, relation: "movieId", tx });

	return {
		rows: rows.map((item) =>
			applyFields<MovieWithRelations, F>({ ...serializeFullRowDates(item), mediaFiles: item.mediaFiles.map(toWireMediaFile) }, fields),
		),
		hasMore,
	};
}

export const moviesRepository = defineRepository(movies, overrides);
