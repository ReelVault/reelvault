import { sleep } from "bun";
import { and, asc, eq, gt, inArray } from "drizzle-orm";

import { serverConfig } from "@/config/server/server.config";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { forEachChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { findCleanupDataForMediaFileIds, type MediaCleanupData } from "@/integrations/drizzle-orm/utils/media-cleanup.reader";
import { deleteOrphansByIds } from "@/repositories/catalog/metadata/cleanup.writer";
import { refreshMediaSummaries } from "@/repositories/catalog/metadata/media-summaries.writer";
import { imageRepository } from "@/repositories/images/images.repository";
import { hasCatalogMediaStats, rebuildCatalogFromLibraries } from "@/repositories/media/media-stats.repository";
import { DomainError } from "@/utils/errors/domain.errors";

import { clearStatsCaches } from "./libraries-tables.utils";
import type { LibraryStatsCaches } from "./libraries.types";
import { invalidateActiveLibraryPaths } from "./reads.reader";

type DeleteOperation = typeof schema.libraryDeleteOperations.$inferSelect;

export interface LibraryDeleteResult {
	pages: number;
	mediaFiles: number;
	artifactStorageKeys: number;
	subtitleFilePaths: number;
	subtitleIds: number;
}

export interface DeleteLibraryPagesOptions {
	pageSize?: number | undefined;
	/** Deletes one committed page's files before the next page is read. */
	onPageCleanup?: ((plan: MediaCleanupData) => void | Promise<void>) | undefined;
}

function emptyResult(): LibraryDeleteResult {
	return { pages: 0, mediaFiles: 0, artifactStorageKeys: 0, subtitleFilePaths: 0, subtitleIds: 0 };
}

function countCleanup(result: LibraryDeleteResult, cleanup: MediaCleanupData): void {
	result.artifactStorageKeys += cleanup.artifactStorageKeys.length;
	result.subtitleFilePaths += cleanup.subtitleFilePaths.length;
	result.subtitleIds += cleanup.subtitleIds.length;
}

async function findOperation(libraryId: string): Promise<DeleteOperation | undefined> {
	const [operation] = await databaseFactory
		.getClient()
		.select()
		.from(schema.libraryDeleteOperations)
		.where(eq(schema.libraryDeleteOperations.libraryId, libraryId))
		.limit(1);

	return operation;
}

/** Starts a marker once; a concurrent delete sees the same row instead of a second cursor. */
async function findOrStartOperation(libraryId: string): Promise<DeleteOperation> {
	const existing = await findOperation(libraryId);
	if (existing) return existing;

	// awaits: sequential — the second read sees the insert committed by the first statement
	await databaseFactory
		.getClient()
		.insert(schema.libraryDeleteOperations)
		.values({ libraryId, candidateMetadataIds: [], state: "deleting" })
		.onConflictDoNothing();
	const created = await findOperation(libraryId);
	if (!created) throw new DomainError("internal", "Library delete operation was not created", { code: "library.delete_operation_missing" });

	return created;
}

/** Drops the marker of a delete that is no longer wanted. */
export async function abandonLibraryDelete(libraryId: string): Promise<void> {
	await databaseFactory.getClient().delete(schema.libraryDeleteOperations).where(eq(schema.libraryDeleteOperations.libraryId, libraryId));
}

async function clearPendingCleanup(libraryId: string): Promise<void> {
	await databaseFactory
		.getClient()
		.update(schema.libraryDeleteOperations)
		.set({ pendingCleanup: null, updatedAt: new Date() })
		.where(eq(schema.libraryDeleteOperations.libraryId, libraryId));
}

async function fetchMediaPage(libraryId: string, pageSize: number, cursor: string | undefined) {
	return await databaseFactory
		.getClient()
		.select({ id: schema.mediaFiles.id, metadataId: schema.mediaFiles.metadataId })
		.from(schema.mediaFiles)
		.where(and(eq(schema.mediaFiles.libraryId, libraryId), cursor ? gt(schema.mediaFiles.id, cursor) : undefined))
		.orderBy(asc(schema.mediaFiles.id))
		.limit(pageSize);
}

/** Deletes the library row and its remaining dependents, including an image nothing else references. */
async function deleteLibraryRows(libraryId: string): Promise<void> {
	await databaseFactory.transaction(async (tx) => {
		const client = databaseFactory.getClient({ tx });
		const [libraryImage] = await client
			.select({ imageId: schema.libraries.imageId })
			.from(schema.libraries)
			.where(eq(schema.libraries.id, libraryId))
			.limit(1);
		await client.delete(schema.mediaFiles).where(eq(schema.mediaFiles.libraryId, libraryId));
		await client.delete(schema.libraryMediaStats).where(eq(schema.libraryMediaStats.libraryId, libraryId));
		// No FK on scan_state.library_id — delete the checkpoint explicitly so a
		// removed library leaves no orphan resume state.
		await client.delete(schema.scanState).where(eq(schema.scanState.libraryId, libraryId));
		await client.delete(schema.libraryDeleteOperations).where(eq(schema.libraryDeleteOperations.libraryId, libraryId));
		await client.delete(schema.libraries).where(eq(schema.libraries.id, libraryId));
		// The deleted library no longer references its image; drop the row so the
		// orphan sweep can reap the file. Images another owner still uses survive.
		if (libraryImage?.imageId) await imageRepository.deleteImageIfUnreferenced(libraryImage.imageId, tx);
		if (await hasCatalogMediaStats(tx)) await rebuildCatalogFromLibraries(tx);
	});
}

/**
 * Deletes a library and its dependents one media page at a time. Each yielded
 * value is one committed page's file cleanup; its cursor, candidate titles and
 * file list are already in the marker when the generator yields, so the caller
 * can delete the files before the next page is read and an interruption leaves
 * an operation the next call resumes. The generator returns only counts.
 */
export async function* streamLibraryDeletePages(
	caches: LibraryStatsCaches,
	libraryId: string,
	pageSize = serverConfig.database.queryChunkSize,
): AsyncGenerator<MediaCleanupData, LibraryDeleteResult> {
	const [library] = await databaseFactory
		.getClient()
		.select({ id: schema.libraries.id })
		.from(schema.libraries)
		.where(eq(schema.libraries.id, libraryId))
		.limit(1);
	if (!library) {
		await abandonLibraryDelete(libraryId);
		return emptyResult();
	}

	const result = emptyResult();
	let operation = await findOrStartOperation(libraryId);
	result.pages = operation.processedPages;
	result.mediaFiles = operation.processedMediaFiles;

	// A crash between the page commit and the file cleanup leaves that page's
	// file list in the marker; finish it before reading any further page.
	if (operation.pendingCleanup) {
		yield operation.pendingCleanup;
		countCleanup(result, operation.pendingCleanup);
		await clearPendingCleanup(libraryId);
		operation = { ...operation, pendingCleanup: null };
	}

	if (operation.state !== "finalizing") {
		let cursor = operation.cursor ?? undefined;
		for (;;) {
			const page = await fetchMediaPage(libraryId, pageSize, cursor);
			if (page.length === 0) break;

			const ids = page.map((row) => row.id);
			const nextCursor = ids.at(-1) ?? "";
			const operationId = operation.id;
			const processedPages = operation.processedPages + 1;
			const processedMediaFiles = operation.processedMediaFiles + page.length;
			const cleanup = await findCleanupDataForMediaFileIds(ids);
			const candidateMetadataIds = [...new Set([...operation.candidateMetadataIds, ...page.map((row) => row.metadataId)])];

			await databaseFactory.transaction(async (tx) => {
				const client = databaseFactory.getClient({ tx });
				await client.delete(schema.mediaFiles).where(inArray(schema.mediaFiles.id, ids));
				await client
					.update(schema.libraryDeleteOperations)
					.set({
						cursor: nextCursor,
						candidateMetadataIds,
						processedPages,
						processedMediaFiles,
						pendingCleanup: cleanup,
						updatedAt: new Date(),
					})
					.where(eq(schema.libraryDeleteOperations.id, operationId));
			});

			cursor = nextCursor;
			operation = {
				...operation,
				cursor: nextCursor,
				candidateMetadataIds,
				processedPages,
				processedMediaFiles,
				pendingCleanup: cleanup,
			};
			result.pages += 1;
			result.mediaFiles += page.length;
			countCleanup(result, cleanup);

			yield cleanup;
			await clearPendingCleanup(libraryId);
			operation = { ...operation, pendingCleanup: null };

			if (page.length < pageSize) break;
			await sleep(1);
		}

		await databaseFactory
			.getClient()
			.update(schema.libraryDeleteOperations)
			.set({ state: "finalizing", updatedAt: new Date() })
			.where(eq(schema.libraryDeleteOperations.id, operation.id));
	}

	// Titles shared with another library stay; titles whose only files were here
	// are removed. Both steps re-check their inputs, so a resumed pass repeats safely.
	// awaits: sequential — the media summaries are read from media rows before the orphan titles are deleted
	await refreshMediaSummaries([...operation.candidateMetadataIds]);
	// The final transaction rebuilds stats only after these orphan titles are gone.
	await forEachChunked(operation.candidateMetadataIds, async (metadataIds) => {
		await deleteOrphansByIds(metadataIds);
	});

	await deleteLibraryRows(libraryId);

	clearStatsCaches(caches);
	invalidateActiveLibraryPaths();

	return result;
}

/**
 * Deletes a library with its media files, the title rows only it used and its
 * scan checkpoint. The optional cleanup callback removes each page's files
 * before the next page is collected; callers that stream the pages themselves
 * use {@link streamLibraryDeletePages} instead.
 */
export async function deleteWithDependents(
	caches: LibraryStatsCaches,
	libraryId: string,
	options: DeleteLibraryPagesOptions = {},
): Promise<LibraryDeleteResult> {
	const pages = streamLibraryDeletePages(caches, libraryId, options.pageSize);
	let step = await pages.next();
	while (!step.done) {
		// awaits: sequential — a page's files are deleted before the next page is collected
		await options.onPageCleanup?.(step.value);
		step = await pages.next();
	}

	return step.value;
}
