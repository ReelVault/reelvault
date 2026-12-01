import type { FieldsQuery, LibrarySorting, PaginatedResponse, PaginationQuery, SelectFields } from "@reelvault/sdk/common";
import { and, eq, ne } from "drizzle-orm";
import { systemSettingsStore } from "@/config/system-settings.store";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { createPageResponse } from "@/integrations/drizzle-orm/query/pagination.utils";
import { filterEquals, filterLike } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import type { QueryMap } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import type { PrimaryIdReadParams } from "@/integrations/drizzle-orm/query/primary-id.reader";
import { selectManyWithFields } from "@/integrations/drizzle-orm/query/table-access/field-projection.utils";
import { findPageWithQueryMap } from "@/integrations/drizzle-orm/query/table-access/reads.reader";
import type { ProjectedSelectParams } from "@/integrations/drizzle-orm/query/table-access/table-access.types";
import { defineFindByIdForRead } from "@/repositories/find-by-id-for-read.utils";
import type { LocalLibraryFilters, LocalLibraryType, LocalLibraryWithRelations } from "@/utils/library.types";
import { loadRelations, toLibraryWithRelations } from "./relations.utils";
import { type LibraryStatsCaches, libraries } from "./shared.types";

const libraryQueryMap: QueryMap<LocalLibraryFilters, LibrarySorting> = {
	filters: {
		name: (value: string) => filterLike(schema.libraries.name, value),
		type: (value: string) => filterEquals(schema.libraries.type, value),
	},
	orderBy: {
		name: schema.libraries.name,
		type: schema.libraries.type,
		createdAt: schema.libraries.createdAt,
		updatedAt: schema.libraries.updatedAt,
	},
	defaults: { sortBy: "name", sortOrder: "asc" },
};

export async function findActiveLibraryPaths(): Promise<
	Array<{ id: string; libraryId: string; path: string; isActive: boolean; subtitleStorageMode?: "global" | "sidecar" | null }>
> {
	const client = databaseFactory.getClient();

	return await client
		.select({
			id: schema.libraryPaths.id,
			libraryId: schema.libraryPaths.libraryId,
			path: schema.libraryPaths.path,
			isActive: schema.libraryPaths.isActive,
			subtitleStorageMode: schema.libraryPaths.subtitleStorageMode,
		})
		.from(schema.libraryPaths)
		.where(eq(schema.libraryPaths.isActive, true));
}

/** Ids of every library, so scan-all can queue them. */
export async function findAllIds(): Promise<string[]> {
	const rows = await databaseFactory.getClient().select({ id: schema.libraries.id }).from(schema.libraries);

	return rows.map((row) => row.id);
}

export async function findWithPaths(
	caches: LibraryStatsCaches,
	libraryId: string,
	tx?: DatabaseTransaction,
): Promise<LocalLibraryWithRelations | undefined> {
	return await findById<never>(caches, { primaryId: libraryId, tx });
}

export async function findPage<F extends string>(
	caches: LibraryStatsCaches,
	query?: PaginationQuery & FieldsQuery<F> & LibrarySorting & LocalLibraryFilters,
): Promise<PaginatedResponse<SelectFields<LocalLibraryWithRelations, F>>> {
	const readPage = async (pageQuery: PaginationQuery & FieldsQuery<F> & LibrarySorting & LocalLibraryFilters) =>
		await findPageWithQueryMap({
			access: libraries,
			queryMap: libraryQueryMap,
			query: pageQuery,
			findMany: (params) => findMany(caches, params),
		});

	// The administrator can define one global order for every client. An explicit
	// client sort or cursor always wins; otherwise read the small library set and
	// apply the saved order before slicing the requested page.
	const orderedIds = systemSettingsStore
		.get("catalog.libraryOrder")
		.split(",")
		.map((id) => id.trim())
		.filter((id) => id.length > 0);
	if (orderedIds.length === 0 || query?.sortBy !== undefined) return await readPage(query ?? {});

	const page = Math.max(1, query?.page ?? 1);
	const limit = Math.min(Math.max(1, query?.limit ?? 20), 500);
	const all = await readPage({ ...query, page: 1, limit: 500 });
	const positions = new Map(orderedIds.map((id, index) => [id, index]));
	const sorted = all.data.toSorted((left, right) => {
		const leftPosition = positions.get(left.id) ?? Number.MAX_SAFE_INTEGER;
		const rightPosition = positions.get(right.id) ?? Number.MAX_SAFE_INTEGER;

		return leftPosition - rightPosition;
	});
	const start = (page - 1) * limit;

	return createPageResponse({ total: all.total, pagination: { page, limit, offset: start }, data: sorted.slice(start, start + limit) });
}

/**
 * Direct existence probe for the create/update conflict checks. Must NOT go
 * through `findPage` — its `total` rides the 10 s count cache, which hides
 * freshly created duplicates and lets a duplicate slip through as 200.
 */
export async function hasNameConflict(name: string, type: LocalLibraryType, excludeLibraryId?: string): Promise<boolean> {
	const conditions = [eq(schema.libraries.name, name), eq(schema.libraries.type, type)];
	if (excludeLibraryId) conditions.push(ne(schema.libraries.id, excludeLibraryId));

	const row = await libraries.selectFirst({ where: and(...conditions) });

	return row !== undefined;
}

/** Binds the library stats caches to the shared read-by-id entry point. */
export function createFindByIdForRead(caches: LibraryStatsCaches) {
	return defineFindByIdForRead<LocalLibraryWithRelations>((params) => findById(caches, params));
}

export async function findMany<F extends string>(
	caches: LibraryStatsCaches,
	{ fields, where, orderBy, limit, offset, tx }: ProjectedSelectParams<F>,
): Promise<Array<SelectFields<LocalLibraryWithRelations, F>>> {
	const data = await selectManyWithFields(libraries, { fields, required: ["id"], where, orderBy, limit, offset, tx });
	const relations = await loadRelations(
		caches,
		data.map((library) => library.id),
		tx,
		fields,
	);

	return data.map((item) => toLibraryWithRelations(item, relations, fields));
}

export async function findById<F extends string>(
	caches: LibraryStatsCaches,
	{ primaryId, fields, tx }: PrimaryIdReadParams<F>,
): Promise<SelectFields<LocalLibraryWithRelations, F> | undefined> {
	const library = await libraries.selectFirstById({ primaryId, tx });

	if (!library) return undefined;

	const relations = await loadRelations(caches, [library.id], tx, fields);

	return toLibraryWithRelations(library, relations, fields);
}
