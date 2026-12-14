import type {
	CursorQuery as CursorPaginationQuery,
	FieldsQuery,
	MediaFile,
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
type DbMovieRow = typeof schema.movies.$inferSelect;
type DbMediaFileRow = typeof schema.mediaFiles.$inferSelect;

/** The stored media-file row fills the SDK media-file DTO: timestamps serialize to ISO. */
function toWireMediaFile(file: DbMediaFileRow): MediaFile {
	return { ...file, createdAt: toIsoTimestamp(file.createdAt), updatedAt: toIsoTimestamp(file.updatedAt) };
}

/** Serializes a full row's timestamps for the SDK DTO. */
/** A stored timestamp fills the SDK DTO as an ISO string; projected rows that dropped the column keep the epoch placeholder the field mask then drops. */
function toIsoTimestamp(value: unknown): string {
	if (value instanceof Date) return value.toISOString();
	if (typeof value === "string") return value;

	return new Date(0).toISOString();
}

function serializeFullMovieDates<T extends { createdAt: Date; updatedAt: Date }>(
	row: T,
): Omit<T, "createdAt" | "updatedAt"> & { createdAt: string; updatedAt: string } {
	return { ...row, createdAt: toIsoTimestamp(row.createdAt), updatedAt: toIsoTimestamp(row.updatedAt) };
}

/** Serializes whichever of the row's timestamps the projection kept; absent keys stay absent. */
function serializeMovieDates<T extends Partial<DbMovieRow>>(
	row: T,
): Omit<T, "createdAt" | "updatedAt"> & { createdAt?: string; updatedAt?: string } {
	const { createdAt, updatedAt, ...rest } = row;

	const result: Omit<T, "createdAt" | "updatedAt"> & { createdAt?: string; updatedAt?: string } = { ...rest };

	if (createdAt instanceof Date) result.createdAt = createdAt.toISOString();
	else if (typeof createdAt === "string") result.createdAt = createdAt;
	if (updatedAt instanceof Date) result.updatedAt = updatedAt.toISOString();
	else if (typeof updatedAt === "string") result.updatedAt = updatedAt;

	return result;
}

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
		return { rows: pageData.map((item) => applyFieldsToPartialRow<MovieWithRelations, F>(serializeMovieDates(item), fields)), hasMore };
	}

	const rows = await findManyWithMediaFiles(pageData, { fields, relation: "movieId", tx });

	return {
		rows: rows.map((item) =>
			applyFields<MovieWithRelations, F>({ ...serializeFullMovieDates(item), mediaFiles: item.mediaFiles.map(toWireMediaFile) }, fields),
		),
		hasMore,
	};
}

export const moviesRepository = defineRepository(movies, overrides);
