import { parse, resolve } from "node:path";

import type { CreateLibraryPath, FieldsQuery, LibrarySorting, Page, PaginationQuery, SelectFields } from "@reelvault/sdk/common";
import type { LibraryCreationCandidate } from "@reelvault/sdk/plugin";

import { env } from "@/config/env.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { metadataProviderSettingsService } from "@/plugins/capabilities/metadata-provider-settings.service";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import type { LibraryRelationsLoadOptions } from "@/repositories/libraries/libraries.types";
import { libraryProviderSettingsRepository } from "@/repositories/libraries/library-provider-settings.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { finalizeEntityDelete } from "@/services/artifacts/delete-with-artifacts.operation";
import { runMediaCleanupChunked } from "@/services/artifacts/media-cleanup.cleaner";
import { libraryActions, type ResourceActionContext, withActions } from "@/services/auth/permissions/resource-actions.service";
import { markCatalogFilterValuesStale } from "@/services/catalog/catalog-filter-options.cache";
import { clearDefaultFacetCache } from "@/services/catalog/metadata/records/facets.cache";
import { invalidateReadCaches } from "@/services/catalog/metadata/records/read-caches.utils";
import { invalidateIngestLibrary } from "@/services/libraries/ingest-library.cache";
import { librariesLog } from "@/services/libraries/libraries.logger";
import { libraryWatcherService } from "@/services/libraries/watching/library-watcher.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { PLUGIN_HOOK_NAMES, pluginHookBus } from "@/system/extensions/plugin.hooks";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { invalidateResponseBodiesForPathPrefixes } from "@/utils/cache/response-body.cache";
import { assertFound, DomainError } from "@/utils/errors/domain.errors";
import { checkFileExistence } from "@/utils/filesystem/file.utils";
import { isSubpath } from "@/utils/filesystem/path.utils";
import type { LocalCreateLibrary, LocalLibraryFilters, LocalLibraryWithRelations, LocalUpdateLibrary } from "@/utils/media/library.types";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { deleteLibraryIconFiles } from "./icon.service";
import { LIBRARY_WRITE_PATH_PREFIXES, normalizeLibraryIcon, normalizeMetadataLanguage } from "./libraries.utils";
import { isUploadedIcon } from "./library-icon.utils";

/** A library write changes the library facet counts and the cached catalog lists. */
function invalidateLibraryCaches(): void {
	invalidateResponseBodiesForPathPrefixes(LIBRARY_WRITE_PATH_PREFIXES);
	clearDefaultFacetCache();
	// The libraries list is part of the global filter values.
	markCatalogFilterValuesStale();
}

const SERVER_DATA_ROOT = resolve(env.ROOT_DIR);

/** Refuses the filesystem root and any path overlapping the server data directory. */
function assertSafeLibraryPath(path: string): void {
	const rootOfPath = parse(path).root;
	const overlapsData = path === SERVER_DATA_ROOT || isSubpath(path, SERVER_DATA_ROOT) || isSubpath(SERVER_DATA_ROOT, path);
	if (path === rootOfPath || overlapsData) {
		throw new DomainError("validation", `Source path is not allowed as a library root: ${path}`, { code: "library.path_conflict" });
	}
}

/**
 * A typo in a source path would otherwise create a library that silently
 * scans nothing — fail the request with the offending path instead.
 *
 * Async and deadline-bounded: `existsSync` on an unreachable network mount
 * blocked the whole event loop, and a path whose storage does not answer is
 * reported separately from a path that is genuinely missing.
 */
async function assertPathsExist(paths: CreateLibraryPath[], existingPaths: readonly string[] = []): Promise<void> {
	// An unchanged path may be temporarily missing because its disk is not
	// mounted yet. Refusing the whole edit would make the library unrenameable
	// until the mount returns; only new or changed paths need to resolve now.
	const existing = new Set(existingPaths.map((path) => resolve(path.trim())));

	await mapConcurrent(paths, systemResourcesService.getIoConcurrency(), async (item) => {
		const resolved = resolve(item.path.trim());
		assertSafeLibraryPath(resolved);
		if (existing.has(resolved)) return;

		const state = await checkFileExistence(resolved);

		if (state === "missing") {
			throw new DomainError("validation", `Source path does not exist: ${resolved}`, { code: "library.path_not_found" });
		}

		if (state === "unavailable") {
			throw new DomainError("timeout", `Source path is not reachable: ${resolved}`, { code: "library.path_unavailable" });
		}
	});
}

/** Existence-checked read for internal scan paths. Skips the provider-priority overrides that only the detail view needs. */
export async function getLibraryForScan<F extends string>(libraryId: string, query: FieldsQuery<F>) {
	const library = await librariesRepository.findByIdForRead(libraryId, query);
	assertFound(library, "Library", libraryId);

	return library;
}

export async function getAllLibraries<F extends string>(
	query?: PaginationQuery & FieldsQuery<F> & LibrarySorting & LocalLibraryFilters,
	options?: LibraryRelationsLoadOptions,
): Promise<Page<SelectFields<LocalLibraryWithRelations, F>>> {
	return await runSafely(librariesLog, "getAll", async () => await librariesRepository.findPage(query, options));
}

/** Detail-read options: sibling listing, plus relation loads a caller will discard. */
export interface LibraryByIdOptions extends LibraryRelationsLoadOptions {
	siblings?: boolean | undefined;
	skipProviderPriorities?: boolean | undefined;
}

export async function getLibraryById<F extends string>(
	libraryId: string,
	query?: FieldsQuery<F>,
	options?: LibraryByIdOptions,
	actionContext?: ResourceActionContext,
) {
	return await runSafely(librariesLog, "getById", async () => {
		const library = await librariesRepository.findByIdForRead(libraryId, query, options);
		assertFound(library, "Library", libraryId);

		if (options?.siblings) {
			let providerPrioritiesPromise: Promise<Awaited<ReturnType<typeof libraryProviderSettingsRepository.listForLibrary>> | null>;
			if (options.skipProviderPriorities === true) {
				providerPrioritiesPromise = Promise.resolve(null);
			} else {
				providerPrioritiesPromise = libraryProviderSettingsRepository.listForLibrary(libraryId);
			}
			const [{ data: siblings }, providerPriorities] = await Promise.all([
				librariesRepository.findPage({ limit: 50 }, { skipPaths: options.skipPaths }),
				providerPrioritiesPromise,
			]);

			const withSiblings = Object.assign(library, { siblings: siblings.filter((sibling) => sibling.id !== library.id) });
			if (providerPriorities !== null) {
				Object.assign(withSiblings, { providerPriorities });
			}

			return withActions(withSiblings, actionContext && libraryActions(actionContext));
		}

		if (options?.skipProviderPriorities !== true) {
			Object.assign(library, {
				providerPriorities: await libraryProviderSettingsRepository.listForLibrary(libraryId),
			});
		}

		return withActions(library, actionContext && libraryActions(actionContext));
	});
}

/** Writes a library's provider priority overrides and returns the list as stored. */
async function writeProviderPriorities(
	libraryId: string,
	priorities: Parameters<typeof metadataProviderSettingsService.setLibraryOverrides>[1],
): Promise<Awaited<ReturnType<typeof libraryProviderSettingsRepository.listForLibrary>>> {
	await metadataProviderSettingsService.setLibraryOverrides(libraryId, priorities);

	return await libraryProviderSettingsRepository.listForLibrary(libraryId);
}

/** Drops the per-library caches a library's own row feeds: its ingest settings and its metadata-language override. */
async function forgetLibraryCaches(libraryId: string): Promise<void> {
	invalidateIngestLibrary(libraryId);
	// Dynamic import keeps the catalog graph out of the library service's module-load cycle.
	const { invalidateLibraryLanguageCache } = await import("@/services/catalog/metadata/providers/library-metadata-language.resolver");
	invalidateLibraryLanguageCache(libraryId);
}

/**
 * Applies what a `beforeLibraryCreate` plugin hook returned. The hook may rename the library and
 * change its paths, but not its type. Each path must be a non-empty string, as client input must be;
 * a path the hook keeps keeps the options the client sent for it, and a path the hook adds has none.
 */
function applyLibraryCreationCandidate(body: LocalCreateLibrary, candidate: LibraryCreationCandidate): LocalCreateLibrary {
	if (candidate.type !== body.type || candidate.name.length === 0 || candidate.paths.some((path) => path.length === 0)) {
		throw new DomainError("validation", "beforeLibraryCreate returned an invalid library candidate", {
			code: "plugin.library_candidate_invalid",
		});
	}

	const optionsByPath = new Map(body.paths.map((item) => [item.path, item] as const));
	const paths: CreateLibraryPath[] = candidate.paths.map((path) => optionsByPath.get(path) ?? { path });

	return { ...body, name: candidate.name, paths };
}

export async function createLibrary<F extends string>(
	body: LocalCreateLibrary,
	query?: FieldsQuery<F>,
	context?: AdminAuditContext,
): Promise<SelectFields<LocalLibraryWithRelations, F>> {
	return await runSafely(librariesLog, "create", async () => {
		const metadataLanguage = normalizeMetadataLanguage(body.metadataLanguage);
		const icon = normalizeLibraryIcon(body.icon);

		// Runs before the library is created and outside any transaction, so a slow hook holds no lock.
		const hook = PLUGIN_HOOK_NAMES.libraryCreate;
		let hooked = body;
		if (pluginHookBus.hasHandlers(hook)) {
			const original: LibraryCreationCandidate = {
				name: body.name,
				type: body.type,
				paths: body.paths.map((item) => item.path),
			};
			const candidate = await pluginHookBus.run(hook, original);
			// Identity (every hook kept the candidate): the remap would only rebuild `body`.
			if (candidate !== original) hooked = applyLibraryCreationCandidate(body, candidate);
		}
		if (hooked === body && (body.name.length === 0 || body.paths.some((item) => item.path.length === 0))) {
			// Validation is not handler-only: service-direct callers reach here without the route schema
			// (`name`/`path` minLength). The type check in apply is tautological on the unchanged body.
			throw new DomainError("validation", "beforeLibraryCreate returned an invalid library candidate", {
				code: "plugin.library_candidate_invalid",
			});
		}

		await assertPathsExist(hooked.paths);
		// Direct probe (not findPage) — the count cache would hide a library
		// created seconds ago and the duplicate would slip through as 200.
		if (await librariesRepository.hasNameConflict(hooked.name, hooked.type)) {
			throw new DomainError("conflict", `A ${hooked.type} library named "${hooked.name}" already exists`, {
				code: "library.name_conflict",
			});
		}

		const withLanguage = metadataLanguage === undefined ? hooked : { ...hooked, metadataLanguage };
		const input = icon === undefined ? withLanguage : { ...withLanguage, icon };
		const library = await librariesRepository.createAndRead(input, query);
		if (!library) {
			// Lost a race against a concurrent create with the same (name, type)
			// — the pre-check above only catches non-concurrent duplicates.
			throw new DomainError("conflict", `A ${hooked.type} library named "${hooked.name}" already exists`, {
				code: "library.name_conflict",
			});
		}

		if (body.providerPriorities) library.providerPriorities = await writeProviderPriorities(library.id, body.providerPriorities);

		recordAuditSafe(
			{
				action: "create",
				resourceType: "library",
				resourceId: library.id,
				after: library,
				context,
			},
			librariesLog.logger,
		);

		invalidateLibraryCaches();
		await libraryWatcherService.syncWatchers();
		// The library row is committed by now, so a plugin reading it sees the new library.
		pluginEventBus.publish("library.created", { libraryId: library.id });

		return library;
	});
}

export async function reorderLibraries(libraryIds: string[]): Promise<{ success: boolean }> {
	return await runSafely(librariesLog, "reorder", async () => {
		await librariesRepository.writeOrder(libraryIds);
		invalidateLibraryCaches();

		return { success: true };
	});
}

export async function updateLibrary<F extends string>(
	libraryId: string,
	body: LocalUpdateLibrary,
	query?: FieldsQuery<F>,
	context?: AdminAuditContext,
): Promise<SelectFields<LocalLibraryWithRelations, F>> {
	return await runSafely(librariesLog, "update", async () => {
		const before = await librariesRepository.findWithPaths(libraryId);
		if (body.paths) await assertPathsExist(body.paths, before?.paths.map((path) => path.path) ?? []);
		assertFound(before, "Library", libraryId);
		// Renaming onto an existing (name, type) would otherwise die on the
		// unique index as a raw 500.
		if (body.name && (await librariesRepository.hasNameConflict(body.name, body.type ?? before.type, libraryId))) {
			throw new DomainError("conflict", `A ${body.type ?? before.type} library named "${body.name}" already exists`, {
				code: "library.name_conflict",
			});
		}

		const metadataLanguage = normalizeMetadataLanguage(body.metadataLanguage);
		const icon = normalizeLibraryIcon(body.icon);
		const withLanguage = metadataLanguage === undefined ? body : { ...body, metadataLanguage };
		const result = await librariesRepository.updateAndRead(libraryId, icon === undefined ? withLanguage : { ...withLanguage, icon }, query);
		assertFound(result, "Library", libraryId);
		await forgetLibraryCaches(libraryId);
		// An uploaded icon the library no longer uses (replaced by a built-in one, or reset) is removed from disk.
		if (isUploadedIcon(before.icon) && result.icon !== before.icon) await deleteLibraryIconFiles(libraryId);

		if (body.providerPriorities) result.providerPriorities = await writeProviderPriorities(libraryId, body.providerPriorities);

		recordAuditSafe(
			{
				action: "update",
				resourceType: "library",
				resourceId: libraryId,
				before,
				after: result,
				context,
			},
			librariesLog.logger,
		);

		invalidateLibraryCaches();
		await libraryWatcherService.syncWatchers();

		return result;
	});
}

export async function deleteLibrary(libraryId: string, context?: AdminAuditContext): Promise<{ success: boolean }> {
	return await runSafely(librariesLog, "delete", async () => {
		const library = await librariesRepository.findWithPaths(libraryId);
		if (!library) await librariesRepository.abandonLibraryDelete(libraryId);
		assertFound(library, "Library", libraryId);

		// Each page's files are deleted before the next page is read, and a
		// failure leaves the resume marker retryable instead of reporting success.
		// awaits: sequential — caches and audit are refreshed only after every page is gone
		await runMediaCleanupChunked(librariesRepository.streamLibraryDeletePages(libraryId));
		await finalizeEntityDelete({
			resourceType: "library",
			resourceId: libraryId,
			before: library,
			invalidate: async () => {
				await forgetLibraryCaches(libraryId);
				// Deleting a library also removes its orphan titles, so every cached catalog and
				// profile list can embed rows that no longer exist — flush like any title delete.
				invalidateReadCaches();
				invalidateLibraryCaches();
				await libraryWatcherService.syncWatchers();
			},
			context,
			logger: librariesLog.logger,
		});
		await deleteLibraryIconFiles(libraryId);
		pluginEventBus.publish("library.deleted", { libraryId });

		return { success: true };
	});
}
