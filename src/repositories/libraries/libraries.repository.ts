import type { FieldsQuery, LibrarySorting, Page, PaginationQuery, SelectFields } from "@reelvault/sdk/common";

import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import type { PrimaryIdReadParams } from "@/integrations/drizzle-orm/query/primary-id.reader";
import { defineRepository } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import type { ProjectedSelectParams } from "@/integrations/drizzle-orm/query/table-access/table-access.types";
import type { MediaCleanupData } from "@/integrations/drizzle-orm/utils/media-cleanup.reader";
import type {
	LocalCreateLibrary,
	LocalLibraryFilters,
	LocalLibraryType,
	LocalLibraryWithRelations,
	LocalUpdateLibrary,
} from "@/utils/media/library.types";

import { clearStatsCaches, createLibraryStatsCaches, libraries } from "./libraries-tables.utils";
import type { LibraryRelationsLoadOptions } from "./libraries.types";
import { writeOrder } from "./order.writer";
import {
	createFindByIdForRead,
	findActiveLibraryPaths,
	findActiveLibraryPathsCached,
	findAllIds,
	findById,
	findHealthPaths,
	findLibraryPaths,
	findMany,
	findPage,
	findSidecarStorageLibrary,
	findWithPaths,
	hasNameConflict,
	type LibraryPathPolicies,
} from "./reads.reader";
import {
	abandonLibraryDelete,
	type DeleteLibraryPagesOptions,
	deleteWithDependents,
	type LibraryDeleteResult,
	streamLibraryDeletePages,
} from "./remove.writer";
import { create, createAndRead, type LibraryCreateParams, type LibraryUpdateParams, update, updateAndRead } from "./writes.writer";

const caches = createLibraryStatsCaches();

const overrides = {
	clearStatsCache(): void {
		clearStatsCaches(caches);
	},

	async findActiveLibraryPaths(): Promise<LibraryPathPolicies[]> {
		return await findActiveLibraryPaths();
	},

	/** The same list for per-request hot reads, dropped on every library or path write. */
	async findActiveLibraryPathsCached(): Promise<LibraryPathPolicies[]> {
		return await findActiveLibraryPathsCached();
	},

	/** Ids of every library, so scan-all can queue them. */
	async findAllIds(): Promise<string[]> {
		return await findAllIds();
	},

	async findWithPaths(
		libraryId: string,
		tx?: DatabaseTransaction,
		options?: LibraryRelationsLoadOptions,
	): Promise<LocalLibraryWithRelations | undefined> {
		return await findWithPaths(caches, libraryId, tx, options);
	},

	/** Storage mode, flavor and per-path modes only — the facts a sidecar write reads. */
	async findSidecarStorageLibrary(libraryId: string) {
		return await findSidecarStorageLibrary(libraryId);
	},

	/** One library's own paths (id and root) for its health fragment; undefined when the library is gone. */
	async findHealthPaths(libraryId: string) {
		return await findHealthPaths(libraryId);
	},

	/** One library's stored path rows, shared with a detail read that serves them too. */
	async findLibraryPaths(libraryId: string) {
		return await findLibraryPaths(libraryId);
	},

	async findPage<F extends string>(
		query?: PaginationQuery & FieldsQuery<F> & LibrarySorting & LocalLibraryFilters,
		options?: LibraryRelationsLoadOptions,
	): Promise<Page<SelectFields<LocalLibraryWithRelations, F>>> {
		return await findPage(caches, query, options);
	},

	/**
	 * Direct existence probe for the create/update conflict checks. Must NOT go
	 * through `findPage` — its `total` rides the 10 s count cache, which hides
	 * freshly created duplicates and lets a duplicate slip through as 200.
	 */
	async hasNameConflict(name: string, type: LocalLibraryType, excludeLibraryId?: string): Promise<boolean> {
		return await hasNameConflict(name, type, excludeLibraryId);
	},

	async createAndRead<F extends string>(body: LocalCreateLibrary, query?: FieldsQuery<F>) {
		return await createAndRead(caches, body, query);
	},

	findByIdForRead: createFindByIdForRead(caches),

	async updateAndRead<F extends string>(libraryId: string, body: LocalUpdateLibrary, query?: FieldsQuery<F>) {
		return await updateAndRead(caches, libraryId, body, query);
	},

	async update(params: LibraryUpdateParams): Promise<void> {
		return await update(caches, params);
	},

	async writeOrder(libraryIds: readonly string[]): Promise<void> {
		await writeOrder(libraryIds);
	},

	async deleteWithDependents(libraryId: string, options?: DeleteLibraryPagesOptions): Promise<LibraryDeleteResult> {
		return await deleteWithDependents(caches, libraryId, options);
	},

	streamLibraryDeletePages(libraryId: string, pageSize?: number): AsyncGenerator<MediaCleanupData, LibraryDeleteResult> {
		return streamLibraryDeletePages(caches, libraryId, pageSize);
	},

	async abandonLibraryDelete(libraryId: string): Promise<void> {
		await abandonLibraryDelete(libraryId);
	},

	async findMany<F extends string>(
		params: ProjectedSelectParams<F>,
		options?: LibraryRelationsLoadOptions,
	): Promise<Array<SelectFields<LocalLibraryWithRelations, F>>> {
		return await findMany(caches, params, options);
	},

	async findById<F extends string>(
		params: PrimaryIdReadParams<F> & LibraryRelationsLoadOptions,
	): Promise<SelectFields<LocalLibraryWithRelations, F> | undefined> {
		return await findById(caches, params);
	},

	/**
	 * Create a new library. Returns undefined when a concurrent request won the
	 * race and the (name, type) row already exists — the service turns that
	 * into a 409 instead of pretending the caller created it.
	 */
	async create<F extends string>(params: LibraryCreateParams<F>): Promise<SelectFields<LocalLibraryWithRelations, F> | undefined> {
		return await create(caches, params);
	},
};

export const librariesRepository = defineRepository(libraries, overrides);
