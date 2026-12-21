import {
	LibraryByIdResponseSchema,
	type LibraryConfiguration,
	LibraryListItemSchema,
	LibraryWithRelationsSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";

import { LibraryScanProgressWithCountersSchema } from "@/api/schemas/libraries/library-scan.schema";
import type { libraryActions } from "@/services/auth/permissions/resource-actions.service";
import { librariesService } from "@/services/libraries/libraries.service";
import type { LocalLibraryWithRelations } from "@/utils/media/library.types";
import { isRecord } from "@/utils/types/type.utils";

/** Relation and stats keys the service read carries that are not part of the core row or any include fragment. */
/** Keys the read carries beyond the core row: dropped unless the caller's `fields` projection names them. */
const NON_CORE_LIBRARY_KEYS = [
	"sortOrder",
	"mediaFiles",
	"totalMediaFiles",
	"totalSize",
	"mediaFileCount",
	"providerPriorities",
	"scanTimeoutMinutes",
] as const;

/** Keys that never ride the core answer, projected or not. */
const ALWAYS_DROPPED_LIBRARY_KEYS = ["siblings"] as const;

/** The stats keys pruned from the core answer unless `fields` names them. */
export const LIBRARY_STAT_KEYS = ["totalMediaFiles", "totalSize", "mediaFileCount"] as const;

/** Administrator scan/storage/provider policy keys; never ride the core row flat, projected or not — admins read them under `configuration`. */
export const LIBRARY_CONFIGURATION_KEYS = [
	"metadataStorageMode",
	"sidecarFlavor",
	"trickplayStorageMode",
	"trickplayAutoOnRefresh",
	"subtitleStorageMode",
	"downloadsPolicy",
	"metadataRefreshPolicy",
	"recognitionStrategy",
	"artworkPolicy",
	"scanIgnorePatterns",
	"scanMaxDepth",
	"nfoLookupDepth",
	"nfoCaseInsensitive",
	"metadataLanguage",
] as const;

/** The administrator configuration fragment of a library row, nested from its flat policy columns. */
export function libraryConfiguration(entity: LocalLibraryWithRelations): LibraryConfiguration {
	const configuration: LibraryConfiguration = {
		metadataStorageMode: entity.metadataStorageMode,
		sidecarFlavor: entity.sidecarFlavor,
		metadataLanguage: entity.metadataLanguage,
	};
	if (entity.trickplayStorageMode !== undefined) configuration.trickplayStorageMode = entity.trickplayStorageMode;
	if (entity.trickplayAutoOnRefresh !== undefined) configuration.trickplayAutoOnRefresh = entity.trickplayAutoOnRefresh;
	if (entity.subtitleStorageMode !== undefined) configuration.subtitleStorageMode = entity.subtitleStorageMode;
	if (entity.downloadsPolicy !== undefined) configuration.downloadsPolicy = entity.downloadsPolicy;
	if (entity.metadataRefreshPolicy !== undefined) configuration.metadataRefreshPolicy = entity.metadataRefreshPolicy;
	if (entity.recognitionStrategy !== undefined) configuration.recognitionStrategy = entity.recognitionStrategy;
	if (entity.artworkPolicy !== undefined) configuration.artworkPolicy = entity.artworkPolicy;
	if (entity.scanIgnorePatterns !== undefined) configuration.scanIgnorePatterns = entity.scanIgnorePatterns;
	if (entity.scanMaxDepth !== undefined) configuration.scanMaxDepth = entity.scanMaxDepth;
	if (entity.nfoLookupDepth !== undefined) configuration.nfoLookupDepth = entity.nfoLookupDepth;
	if (entity.nfoCaseInsensitive !== undefined) configuration.nfoCaseInsensitive = entity.nfoCaseInsensitive;

	return configuration;
}

/** The field names of a projection, so a non-core key the caller asked for is kept. */
export function requestedFields(fields: string | undefined): ReadonlySet<string> {
	return new Set((fields ?? "").split(",").map((field) => field.trim()));
}

/** Drops every non-core key the projection did not ask for. */
export function pruneLibraryRow(row: Record<string, unknown>, requested: ReadonlySet<string>): void {
	for (const key of NON_CORE_LIBRARY_KEYS) {
		if (!requested.has(key)) Reflect.deleteProperty(row, key);
	}
	for (const key of ALWAYS_DROPPED_LIBRARY_KEYS) Reflect.deleteProperty(row, key);
	for (const key of LIBRARY_CONFIGURATION_KEYS) Reflect.deleteProperty(row, key);
}

/**
 * The by-id response: the SDK core-plus-includes shape, with the scan in the
 * dedicated route's with-counters form. An explicit `siblings=true` answers
 * the full detail as before, so the relations shape and `siblings` ride along.
 */
export const LibraryByIdResponseWithCountersSchema = t.Object({
	...LibraryByIdResponseSchema.properties,
	...LibraryWithRelationsSchema.properties,
	scan: t.Optional(t.Union([LibraryScanProgressWithCountersSchema, t.Null()])),
	siblings: t.Optional(t.Array(LibraryWithRelationsSchema)),
});

/** The list response: the SDK list-item row, with the scan in the with-counters form. */
export const LibraryListItemWithCountersSchema = t.Object({
	...LibraryListItemSchema.properties,
	scan: t.Optional(t.Union([LibraryScanProgressWithCountersSchema, t.Null()])),
});

export type LibraryScanProgressEntry = Awaited<ReturnType<typeof librariesService.getScanProgress>>["data"][number];
export type LibraryHealthEntry = Awaited<ReturnType<typeof librariesService.getHealth>>["data"][number];

/** The current scans and path health, fetched once and mapped by library id, each only when asked for; path health is administrator-only. */
export async function libraryFragmentMaps(
	included: ReadonlySet<string>,
	isAdmin: boolean,
): Promise<{
	scanByLibraryId: Map<string, LibraryScanProgressEntry>;
	healthByLibraryId: Map<string, LibraryHealthEntry>;
}> {
	const scanProgressPromise = included.has("scan") ? librariesService.getScanProgress() : undefined;
	const healthPromise = included.has("health") && isAdmin ? librariesService.getHealth() : undefined;
	const [scanProgress, health] = await Promise.all([scanProgressPromise, healthPromise]);

	return {
		scanByLibraryId: new Map((scanProgress?.data ?? []).map((scan) => [scan.libraryId, scan])),
		healthByLibraryId: new Map((health?.data ?? []).map((item) => [item.libraryId, item])),
	};
}

/**
 * A fragment read's outcome carried as a value. The detail route starts its fragments beside the
 * core read, whose error keeps precedence: a missing library answers 404 even when a fragment read
 * fails, so the core read is awaited first and only a started outcome is inspected afterwards.
 */
export type FragmentOutcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

export function settled<T>(promise: Promise<T>): Promise<FragmentOutcome<T>> {
	return promise.then(
		(value): FragmentOutcome<T> => ({ ok: true, value }),
		(error: unknown): FragmentOutcome<T> => ({ ok: false, error }),
	);
}

/**
 * One list row answers the core library row, restoring each fragment only on
 * request — the shape the by-id route answers for one library.
 */
export interface LibraryListRowOptions {
	included: ReadonlySet<string>;
	requested: ReadonlySet<string>;
	scanByLibraryId: ReadonlyMap<string, LibraryScanProgressEntry>;
	healthByLibraryId: ReadonlyMap<string, LibraryHealthEntry>;
	actions: ReturnType<typeof libraryActions> | undefined;
	isAdmin: boolean;
}

type LibraryListRow = (typeof LibraryListItemWithCountersSchema)["static"];
type LibraryPageRow = Awaited<ReturnType<typeof librariesService.getAll>>["data"][number];

export function libraryListRow(entity: LibraryPageRow, options: LibraryListRowOptions): LibraryListRow {
	const { included, requested, scanByLibraryId, healthByLibraryId, actions, isAdmin } = options;

	const result = { ...entity };

	const keepPaths = included.has("paths") && isAdmin;

	pruneLibraryRow(result, requested);
	if (!keepPaths) Reflect.deleteProperty(result, "paths");
	if (!included.has("actions")) Reflect.deleteProperty(result, "actions");

	const fragment: Pick<LibraryListRow, "scan" | "health" | "configuration"> = {};

	if (included.has("configuration") && isAdmin) fragment.configuration = libraryConfiguration(entity);
	if (included.has("scan")) fragment.scan = scanByLibraryId.get(entity.id) ?? null;
	if (included.has("health") && isAdmin) {
		const entry = healthByLibraryId.get(entity.id);

		if (entry) fragment.health = entry;
	}

	return { ...result, ...(actions === undefined ? {} : { actions }), ...fragment };
}

export type LibraryFragments = Pick<(typeof LibraryByIdResponseWithCountersSchema)["static"], "scan" | "health" | "configuration">;

function forEachDetailRow(detail: Record<string, unknown>, visit: (row: Record<string, unknown>) => void): void {
	visit(detail);

	const siblings: unknown = Reflect.get(detail, "siblings");
	if (!Array.isArray(siblings)) return;

	for (const sibling of siblings) {
		if (isRecord(sibling)) visit(sibling);
	}
}

/** Drops the flat administrator policy columns from a detail row and every sibling; the nested `configuration` fragment (already merged) stays. */
export function pruneLibraryDetailConfiguration(detail: Record<string, unknown>): void {
	forEachDetailRow(detail, (row) => {
		for (const key of LIBRARY_CONFIGURATION_KEYS) Reflect.deleteProperty(row, key);
	});
}

/** Drops the path lists from a detail row and every sibling for a caller who is not an administrator. */
export function pruneLibraryDetailPaths(detail: Record<string, unknown>): void {
	forEachDetailRow(detail, (row) => Reflect.deleteProperty(row, "paths"));
}

/** Resolves the by-id fragments once the core read has answered, so a missing library's 404 keeps precedence over a fragment failure. */
export interface ResolveLibraryFragmentsInput {
	entity: LocalLibraryWithRelations;
	libraryId: string;
	included: ReadonlySet<string>;
	isAdmin: boolean;
	scanOutcomePromise: Promise<FragmentOutcome<Awaited<ReturnType<typeof librariesService.getScanProgress>>>> | undefined;
	healthOutcomePromise: Promise<FragmentOutcome<LibraryHealthEntry | undefined>> | undefined;
}

export async function resolveLibraryFragments({
	entity,
	libraryId,
	included,
	isAdmin,
	scanOutcomePromise,
	healthOutcomePromise,
}: ResolveLibraryFragmentsInput): Promise<LibraryFragments> {
	const fragments: LibraryFragments = {};

	if (included.has("configuration") && isAdmin) fragments.configuration = libraryConfiguration(entity);

	if (scanOutcomePromise) {
		const scanOutcome = await scanOutcomePromise;
		if (!scanOutcome.ok) throw scanOutcome.error;
		fragments.scan = scanOutcome.value.data.find((scan) => scan.libraryId === libraryId) ?? null;
	}
	if (healthOutcomePromise && isAdmin) {
		const healthOutcome = await healthOutcomePromise;
		if (!healthOutcome.ok) throw healthOutcome.error;
		if (healthOutcome.value) fragments.health = healthOutcome.value;
	}

	return fragments;
}
