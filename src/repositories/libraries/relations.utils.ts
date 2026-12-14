import type { FieldsConfig, MediaFile, SelectFields } from "@reelvault/sdk/common";
import { inArray } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { applyFields, applyFieldsToPartialRow, includesField } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { buildMediaFileProjection } from "@/integrations/drizzle-orm/utils/media-file-projection.builder";
import { groupBy } from "@/utils/array/array.utils";
import type { LocalLibraryWithRelations } from "@/utils/media/library.types";
import type {
	EnrichedLibraryPath,
	LibraryRelations,
	LibraryRelationsLoadOptions,
	LibraryStats,
	LibraryStatsCaches,
} from "./libraries.types";
import { enrichPathsWithStats, loadLibraryStats } from "./stats.reader";

export async function loadRelations<F extends string>(
	caches: LibraryStatsCaches,
	libraryIds: string[],
	tx?: DatabaseTransaction,
	fields?: FieldsConfig<F>,
	options?: LibraryRelationsLoadOptions,
): Promise<LibraryRelations> {
	if (libraryIds.length === 0) {
		return { paths: new Map(), mediaFiles: new Map(), stats: new Map() };
	}

	const client = databaseFactory.getClient({ tx });
	const mediaFileProjection = fields?.relations.mediaFiles?.length
		? buildMediaFileProjection(fields.relations.mediaFiles, "libraryId")
		: undefined;
	const shouldLoadMediaFiles = Boolean(fields?.fields.length && includesField(fields, "mediaFiles"));
	const shouldLoadPaths = options?.skipPaths !== true && (!fields?.fields.length || includesField(fields, "paths"));
	// The aggregate is only needed when the caller reads library-level stats or
	// paths (single-path path stats reuse it). Narrow field reads like
	// `{fields:"id,type"}` must not pay for a COUNT+SUM over media_files.
	const shouldLoadStats =
		options?.skipStats !== true &&
		(!fields?.fields.length ||
			shouldLoadPaths ||
			includesField(fields, "totalMediaFiles") ||
			includesField(fields, "totalSize") ||
			includesField(fields, "mediaFileCount"));

	// Uncached ids are aggregated in one query and cached per key; concurrent
	// callers sharing a library id reuse a single in-flight load.
	let libraryStatsPromise: Promise<Map<string, LibraryStats>>;
	if (!shouldLoadStats) {
		libraryStatsPromise = Promise.resolve(new Map<string, LibraryStats>());
	} else if (tx) {
		libraryStatsPromise = loadLibraryStats(libraryIds, tx);
	} else {
		libraryStatsPromise = caches.libraryStatsCache.getOrSetMany(libraryIds, async (missing) => await loadLibraryStats(missing));
	}

	let pathsPromise: PromiseLike<Array<typeof schema.libraryPaths.$inferSelect>>;
	if (shouldLoadPaths) {
		pathsPromise = client.select().from(schema.libraryPaths).where(inArray(schema.libraryPaths.libraryId, libraryIds));
	} else {
		pathsPromise = Promise.resolve([]);
	}
	let mediaFilesPromise: PromiseLike<Array<typeof schema.mediaFiles.$inferSelect>>;
	if (!shouldLoadMediaFiles) {
		mediaFilesPromise = Promise.resolve([]);
	} else if (mediaFileProjection) {
		mediaFilesPromise = client.select(mediaFileProjection).from(schema.mediaFiles).where(inArray(schema.mediaFiles.libraryId, libraryIds));
	} else {
		mediaFilesPromise = client.select().from(schema.mediaFiles).where(inArray(schema.mediaFiles.libraryId, libraryIds));
	}

	const rawPaths = await pathsPromise;
	const mediaFiles = await mediaFilesPromise;
	const libraryStats = await libraryStatsPromise;

	let enrichedPaths: Map<string, EnrichedLibraryPath[]>;
	if (shouldLoadPaths && rawPaths.length > 0) {
		enrichedPaths = await enrichPathsWithStats(caches, libraryIds, rawPaths, libraryStats, {
			tx,
			skipPathStats: options?.skipStats === true,
		});
	} else {
		enrichedPaths = new Map<string, EnrichedLibraryPath[]>();
	}

	return {
		paths: enrichedPaths,
		mediaFiles: groupBy(mediaFiles, (file) => file.libraryId),
		stats: libraryStats,
	};
}

/**
 * Whether every key the DTO builder below augments is excluded by `fields`,
 * memoized per fields config: a page maps many rows over one config object,
 * so the `includesField` probes run once per page instead of once per row.
 * Configs are read-only downstream (`includesField` memoizes on them the
 * same way), and the WeakMap drops the entry with the config.
 */
const excludesAugmentedKeys = new WeakMap<object, boolean>();

function excludesAllAugmentedKeys<F extends string>(fields: FieldsConfig<F> | undefined): boolean {
	if (!fields?.fields.length) return false;

	const cached = excludesAugmentedKeys.get(fields);
	if (cached !== undefined) return cached;

	const excluded = !(
		includesField(fields, "paths") ||
		includesField(fields, "mediaFiles") ||
		includesField(fields, "totalMediaFiles") ||
		includesField(fields, "totalSize") ||
		includesField(fields, "mediaFileCount")
	);
	excludesAugmentedKeys.set(fields, excluded);

	return excluded;
}

/** A stored timestamp fills the SDK DTO as an ISO string; projected rows that dropped the column keep the epoch placeholder the field mask then drops. */
function toIsoTimestamp(value: unknown): string {
	if (value instanceof Date) return value.toISOString();
	if (typeof value === "string") return value;

	return new Date(0).toISOString();
}

function toWireMediaFile(file: typeof schema.mediaFiles.$inferSelect): MediaFile {
	return { ...file, createdAt: toIsoTimestamp(file.createdAt), updatedAt: toIsoTimestamp(file.updatedAt) };
}

/** Builds the library DTO (relations applied) shared by `findMany` and `findById`. */
export function toLibraryWithRelations<F extends string>(
	item: typeof schema.libraries.$inferSelect,
	relations: LibraryRelations,
	fields?: FieldsConfig<F>,
): SelectFields<LocalLibraryWithRelations, F> {
	if (excludesAllAugmentedKeys(fields)) {
		return applyFieldsToPartialRow<LocalLibraryWithRelations, F>(
			{ ...item, createdAt: item.createdAt.toISOString(), updatedAt: item.updatedAt.toISOString() },
			fields,
		);
	}

	const stats = relations.stats.get(item.id) ?? { totalMediaFiles: 0, totalSize: 0 };

	return applyFields<LocalLibraryWithRelations, F>(
		{
			...item,
			createdAt: item.createdAt.toISOString(),
			updatedAt: item.updatedAt.toISOString(),
			totalMediaFiles: stats.totalMediaFiles,
			totalSize: stats.totalSize,
			mediaFileCount: stats.totalMediaFiles,
			paths: (relations.paths.get(item.id) ?? []).map((path) => ({
				...path,
				createdAt: path.createdAt.toISOString(),
				updatedAt: path.updatedAt.toISOString(),
			})),
			mediaFiles: (relations.mediaFiles.get(item.id) ?? []).map((file) => toWireMediaFile(file)),
		},
		fields,
	);
}
