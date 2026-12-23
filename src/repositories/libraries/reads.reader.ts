import type {
	FieldsQuery,
	LibrarySorting,
	MetadataStorageMode,
	Page,
	PaginationQuery,
	SelectFields,
	SidecarFlavor,
} from "@reelvault/sdk/common";
import { and, eq, ne, sql } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { filterEquals, filterLike } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import type { QueryMap } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import type { PrimaryIdReadParams } from "@/integrations/drizzle-orm/query/primary-id.reader";
import { selectManyWithFields } from "@/integrations/drizzle-orm/query/table-access/field-projection.utils";
import { findPageWithQueryMap } from "@/integrations/drizzle-orm/query/table-access/reads.reader";
import type { ProjectedSelectParams } from "@/integrations/drizzle-orm/query/table-access/table-access.types";
import { defineFindByIdForRead } from "@/repositories/shared/find-by-id-for-read.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import type { LocalLibraryFilters, LocalLibraryType, LocalLibraryWithRelations } from "@/utils/media/library.types";

import { libraries } from "./libraries-tables.utils";
import type { LibraryPathRow, LibraryRelationsLoadOptions, LibraryStatsCaches } from "./libraries.types";
import { LIBRARY_CONFIGURATION_KEYS, loadRelations, toLibraryWithRelations } from "./relations.utils";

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

const libraryPositionQueryMap: QueryMap<LocalLibraryFilters, LibrarySorting> = {
	...libraryQueryMap,
	orderBy: {
		...libraryQueryMap.orderBy,
		name: sql`${schema.libraries.sortOrder}, ${schema.libraries.name}`,
	},
};

export interface LibraryPathPolicies {
	readonly id: string;
	readonly libraryId: string;
	readonly path: string;
	readonly isActive: boolean;
	readonly subtitleStorageMode?: "global" | "sidecar" | null;
	readonly trickplayStorageMode?: "global" | "sidecar" | null;
	readonly trickplayAutoOnRefresh?: boolean | null;
	readonly metadataStorageMode?: "database" | "sidecar" | "database_and_sidecar" | null;
	readonly downloadsPolicy?: "inherit" | "enabled" | "disabled" | null;
	readonly metadataRefreshPolicy?: "inherit" | "auto" | "manual" | "never" | null;
	readonly recognitionStrategy?: "inherit" | "auto" | "movies_first" | "series_first" | "name_only" | null;
	readonly artworkPolicy?: "inherit" | "download" | "local_only" | "none" | null;
	readonly scanIgnorePatterns?: string | null;
	readonly scanMaxDepth?: number | null;
	readonly nfoLookupDepth?: number | null;
	readonly nfoCaseInsensitive?: boolean | null;
	readonly libraryDownloadsPolicy?: "inherit" | "enabled" | "disabled" | null;
	readonly libraryMetadataRefreshPolicy?: "inherit" | "auto" | "manual" | "never" | null;
	readonly libraryRecognitionStrategy?: "inherit" | "auto" | "movies_first" | "series_first" | "name_only" | null;
	readonly libraryArtworkPolicy?: "inherit" | "download" | "local_only" | "none" | null;
	readonly libraryScanIgnorePatterns?: string | null;
	readonly libraryScanMaxDepth?: number | null;
	readonly libraryNfoLookupDepth?: number | null;
	readonly libraryNfoCaseInsensitive?: boolean | null;
}

/**
 * The whole active path list is one value: every read wants all of it, and a
 * write drops it. The cache's own generation keeps a load started before a
 * write from storing its stale result after the invalidation.
 */
const activeLibraryPathsCache = new MemoryCache<LibraryPathPolicies[]>({
	ttlMs: -1,
	maxSize: 1,
	name: "active-library-paths",
});

/** Active library paths with both path-level and library-level policy overrides. */
export async function findActiveLibraryPaths(): Promise<LibraryPathPolicies[]> {
	const client = databaseFactory.getClient();

	return await client
		.select({
			id: schema.libraryPaths.id,
			libraryId: schema.libraryPaths.libraryId,
			path: schema.libraryPaths.path,
			isActive: schema.libraryPaths.isActive,
			subtitleStorageMode: schema.libraryPaths.subtitleStorageMode,
			trickplayStorageMode: schema.libraryPaths.trickplayStorageMode,
			trickplayAutoOnRefresh: schema.libraryPaths.trickplayAutoOnRefresh,
			metadataStorageMode: schema.libraryPaths.metadataStorageMode,
			downloadsPolicy: schema.libraryPaths.downloadsPolicy,
			metadataRefreshPolicy: schema.libraryPaths.metadataRefreshPolicy,
			recognitionStrategy: schema.libraryPaths.recognitionStrategy,
			artworkPolicy: schema.libraryPaths.artworkPolicy,
			scanIgnorePatterns: schema.libraryPaths.scanIgnorePatterns,
			scanMaxDepth: schema.libraryPaths.scanMaxDepth,
			nfoLookupDepth: schema.libraryPaths.nfoLookupDepth,
			nfoCaseInsensitive: schema.libraryPaths.nfoCaseInsensitive,
			libraryDownloadsPolicy: schema.libraries.downloadsPolicy,
			libraryMetadataRefreshPolicy: schema.libraries.metadataRefreshPolicy,
			libraryRecognitionStrategy: schema.libraries.recognitionStrategy,
			libraryArtworkPolicy: schema.libraries.artworkPolicy,
			libraryScanIgnorePatterns: schema.libraries.scanIgnorePatterns,
			libraryScanMaxDepth: schema.libraries.scanMaxDepth,
			libraryNfoLookupDepth: schema.libraries.nfoLookupDepth,
			libraryNfoCaseInsensitive: schema.libraries.nfoCaseInsensitive,
		})
		.from(schema.libraryPaths)
		.innerJoin(schema.libraries, eq(schema.libraryPaths.libraryId, schema.libraries.id))
		.where(eq(schema.libraryPaths.isActive, true));
}

/**
 * The active paths for hot per-request reads (artifact GETs resolve a sidecar
 * key against them on every request). Callers that must observe a path change
 * the moment it is written keep the live read above; this one is dropped by
 * every library or path write, and the cache's generation keeps a load started
 * before that write from storing its stale result after it. The returned list
 * is shared with other callers and must be treated as read-only.
 */
export async function findActiveLibraryPathsCached(): Promise<LibraryPathPolicies[]> {
	return await activeLibraryPathsCache.getOrSet("active", findActiveLibraryPaths);
}

/** Drops the cached active paths after a library or path write committed. */
export function invalidateActiveLibraryPaths(): void {
	activeLibraryPathsCache.delete("active");
}

/** Ids of every library, so scan-all can queue them. */
export async function findAllIds(): Promise<string[]> {
	const rows = await databaseFactory.getClient().select({ id: schema.libraries.id }).from(schema.libraries);

	return rows.map((row) => row.id);
}

/** The library facts a sidecar write consumes: storage mode, flavor and per-path modes. */
export interface LibrarySidecarStorage {
	readonly metadataStorageMode: MetadataStorageMode;
	readonly sidecarFlavor: SidecarFlavor;
	readonly paths: Array<{ path: string; metadataStorageMode: MetadataStorageMode | null }>;
}

/**
 * One narrow join for sidecar syncs: every path (active or not, as the
 * hydrated read returned them) with only the two mode columns and the flavor.
 * Skips the hydrated library's stats aggregates and per-path enrichment,
 * which no sidecar write reads.
 */
export async function findSidecarStorageLibrary(libraryId: string): Promise<LibrarySidecarStorage | undefined> {
	const rows = await databaseFactory
		.getClient()
		.select({
			metadataStorageMode: schema.libraries.metadataStorageMode,
			sidecarFlavor: schema.libraries.sidecarFlavor,
			path: schema.libraryPaths.path,
			pathMetadataStorageMode: schema.libraryPaths.metadataStorageMode,
		})
		.from(schema.libraries)
		.leftJoin(schema.libraryPaths, eq(schema.libraryPaths.libraryId, schema.libraries.id))
		.where(eq(schema.libraries.id, libraryId));
	const first = rows[0];
	if (!first) return undefined;

	return {
		metadataStorageMode: first.metadataStorageMode,
		sidecarFlavor: first.sidecarFlavor,
		paths: rows.flatMap((row) => (row.path === null ? [] : [{ path: row.path, metadataStorageMode: row.pathMetadataStorageMode }])),
	};
}

/** One library path as the health report reads it: the stable id and the configured root. */
export interface LibraryHealthPath {
	readonly id: string;
	readonly path: string;
}

/**
 * One library's paths for its health fragment: undefined when the library does not exist, an empty
 * list when it has no paths. One narrow join, so a detail request never hydrates (or stats) the
 * other libraries' paths.
 */
export async function findHealthPaths(libraryId: string): Promise<LibraryHealthPath[] | undefined> {
	const rows = await databaseFactory
		.getClient()
		.select({
			pathId: schema.libraryPaths.id,
			path: schema.libraryPaths.path,
		})
		.from(schema.libraries)
		.leftJoin(schema.libraryPaths, eq(schema.libraryPaths.libraryId, schema.libraries.id))
		.where(eq(schema.libraries.id, libraryId));
	if (rows.length === 0) return undefined;

	return rows.flatMap((row) => (row.pathId === null || row.path === null ? [] : [{ id: row.pathId, path: row.path }]));
}

/**
 * One library's stored path rows: the same rows, in the same order, the detail
 * read loads. A detail request that also needs them elsewhere (the health
 * fragment) reads them once here and hands them to the relation loader.
 */
export async function findLibraryPaths(libraryId: string): Promise<LibraryPathRow[]> {
	return await databaseFactory.getClient().select().from(schema.libraryPaths).where(eq(schema.libraryPaths.libraryId, libraryId));
}

export async function findWithPaths(
	caches: LibraryStatsCaches,
	libraryId: string,
	tx?: DatabaseTransaction,
	options?: LibraryRelationsLoadOptions,
): Promise<LocalLibraryWithRelations | undefined> {
	return await findById<never>(caches, { primaryId: libraryId, tx, skipPaths: options?.skipPaths, skipStats: options?.skipStats });
}

export async function findPage<F extends string>(
	caches: LibraryStatsCaches,
	query?: PaginationQuery & FieldsQuery<F> & LibrarySorting & LocalLibraryFilters,
	options?: LibraryRelationsLoadOptions,
): Promise<Page<SelectFields<LocalLibraryWithRelations, F>>> {
	return await findPageWithQueryMap({
		access: libraries,
		queryMap: query?.sortBy === undefined && query?.sortOrder === undefined ? libraryPositionQueryMap : libraryQueryMap,
		query,
		findMany: (params) => findMany(caches, params, options),
	});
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

/** Binds the library stats caches to the shared read-by-id entry point; the route gating options ride its options passthrough into `findById`. */
export function createFindByIdForRead(caches: LibraryStatsCaches) {
	return defineFindByIdForRead<LocalLibraryWithRelations>((params) => findById(caches, params));
}

export async function findMany<F extends string>(
	caches: LibraryStatsCaches,
	{ fields, where, orderBy, limit, offset, tx }: ProjectedSelectParams<F>,
	options?: LibraryRelationsLoadOptions,
): Promise<Array<SelectFields<LocalLibraryWithRelations, F>>> {
	const data = await selectManyWithFields(libraries, {
		fields,
		required: options?.configuration ? ["id", ...LIBRARY_CONFIGURATION_KEYS] : ["id"],
		where,
		orderBy,
		limit,
		offset,
		tx,
	});
	const relations = await loadRelations(
		caches,
		data.map((library) => library.id),
		tx,
		fields,
		options,
	);

	return data.map((item) => toLibraryWithRelations(item, relations, fields, options?.configuration === true));
}

export async function findById<F extends string>(
	caches: LibraryStatsCaches,
	{ primaryId, fields, tx, skipPaths, skipStats, paths }: PrimaryIdReadParams<F> & LibraryRelationsLoadOptions,
): Promise<SelectFields<LocalLibraryWithRelations, F> | undefined> {
	const library = await libraries.selectFirstById({ primaryId, tx });

	if (!library) return undefined;

	const relations = await loadRelations(caches, [library.id], tx, fields, { skipPaths, skipStats, paths });

	return toLibraryWithRelations(library, relations, fields);
}
