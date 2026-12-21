import { and, asc, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";

import { MINUTE, serverConstants } from "@/config/server/server.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { collectKeysetPages } from "@/integrations/drizzle-orm/query/keyset/keyset-pages.utils";
import { parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { defineRepository, defineTableAccess } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import { metadataImageOn } from "@/integrations/drizzle-orm/utils/join-conditions.utils";
import { type PosterAndBackdropPaths, selectPosterAndBackdropPaths } from "@/integrations/drizzle-orm/utils/poster-backdrop-paths.reader";
import { createLocalStableKey } from "@/integrations/drizzle-orm/utils/stable-key.utils";
import { episodesRepository } from "@/repositories/catalog/episodes.repository";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { refreshHasPoster } from "@/repositories/catalog/metadata/poster-presence.writer";
import { peopleRepository } from "@/repositories/catalog/people.repository";
import { seasonsRepository } from "@/repositories/catalog/seasons.repository";
import { IMAGE_WIRE_FIELDS } from "@/repositories/shared/wire-serialization.utils";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { createLoopYielder } from "@/utils/async/event-loop.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { assertExists, DomainError } from "@/utils/errors/domain.errors";
import { normalizePath } from "@/utils/filesystem/path.utils";
import { type CatalogImageType, LOCAL_IMAGE_URL_PREFIX } from "@/utils/images/image-storage.utils";

import type { ImageOwnerRef } from "./images.types";

/** A processed image file ready to be stored under its stable key. */
export interface PersistedImageInput {
	localPath: string;
	contentType: string;
	width: number;
	height: number;
	fileSize: number;
	sourceHash: string;
	stableKey: string;
}

/** The owner an image is stored for: its stable key, and the file it holds today. */
export interface ImageOwnerTarget {
	ownerStableKey: string;
	currentLocalPath?: string | undefined;
}

/** Keyset page size for image sweep queries (optimization candidates, orphan scan). */
const IMAGE_SWEEP_PAGE_SIZE = 1000;

/** Work between event-loop hand-backs during the orphan sweep (the retention prune's slice). */
const IMAGE_SWEEP_SLICE_MS = 2;

const IMAGE_FILE_CACHE_TTL_MS = 30 * MINUTE;
const IMAGE_FILE_CACHE_MAX_ENTRIES = 5000;

const images = defineTableAccess("images", { primaryKeyColumn: "id" });

export interface ImageFileRead {
	localPath: string;
	contentType: string;
	width: number | null;
	height: number | null;
}

const fileReadCache = new MemoryCache<ImageFileRead>({
	ttlMs: IMAGE_FILE_CACHE_TTL_MS,
	maxSize: IMAGE_FILE_CACHE_MAX_ENTRIES,
	name: "image-file-read",
});

const overrides = {
	/** Rows that already claim either identity of an image adopted from a manifest. */
	async findImageAdoptionRows(stableKey: string, localPath: string) {
		return await databaseFactory
			.getClient()
			.select({ stableKey: schema.images.stableKey, localPath: schema.images.localPath })
			.from(schema.images)
			.where(or(eq(schema.images.stableKey, stableKey), eq(schema.images.localPath, localPath)))
			.limit(2);
	},

	/** Registers a row for a blob that is already on disk; never overwrites another owner's row. */
	async adoptImage(image: PersistedImageInput) {
		const [row] = await images.insertReturning({
			values: { ...imageRowValues(image), stableKey: image.stableKey },
			onConflict: "doNothing",
		});

		return row;
	},

	async findForFileRead(imageId: string): Promise<ImageFileRead | undefined> {
		const cached = fileReadCache.get(imageId);
		if (cached) return cached;

		const result = await images.findById({
			primaryId: imageId,
			fields: parseFields({ fields: "localPath,contentType,width,height" }),
		});
		if (result?.localPath && result.contentType) {
			const entry: ImageFileRead = {
				localPath: result.localPath,
				contentType: result.contentType,
				width: result.width,
				height: result.height,
			};
			fileReadCache.set(imageId, entry);

			return entry;
		}

		return undefined;
	},

	async deleteAndReturn(imageId: string) {
		const deleted = await databaseFactory.transaction(
			async (tx) => {
				const client = databaseFactory.getClient({ tx });
				const posterOwners = await client
					.select({ metadataId: schema.metadataImages.metadataId })
					.from(schema.metadataImages)
					.where(and(eq(schema.metadataImages.imageId, imageId), eq(schema.metadataImages.imageType, "poster")));
				const deletedRow = await images.deleteAndReturn({ primaryId: imageId, tx });
				await refreshHasPoster(
					posterOwners.map((row) => row.metadataId),
					tx,
				);

				return deletedRow;
			},
			{ immediate: true },
		);
		// Dropped after the commit: a read racing the open transaction sees the
		// still-committed row on the main connection and would re-cache it.
		fileReadCache.delete(imageId);

		return deleted;
	},

	async findOutdatedImageIds(currentVersion: number) {
		const outdated = or(isNull(schema.images.optimizationVersion), lt(schema.images.optimizationVersion, currentVersion));
		// Probe first: the version index answers "any outdated?" without the ordered
		// keyset sweep walking the PK index over a library where nothing matches.
		const [probe] = await databaseFactory
			.getClient()
			.select({ one: sql`1` })
			.from(schema.images)
			.where(outdated)
			.limit(1);
		if (!probe) return [];

		// Keyset-paged sweep — the optimization worker only needs the id list, but a
		// single SELECT over a huge library would pin the event loop.
		const ids: string[] = [];
		await collectKeysetPages({
			pageSize: IMAGE_SWEEP_PAGE_SIZE,
			fetchPage: (cursor) =>
				databaseFactory
					.getClient()
					.select({ id: schema.images.id })
					.from(schema.images)
					.where(and(outdated, cursor ? gt(schema.images.id, cursor) : undefined))
					.orderBy(asc(schema.images.id))
					.limit(IMAGE_SWEEP_PAGE_SIZE),
			onPage: (rows) => {
				ids.push(...rows.map((row) => row.id));
			},
		});

		return ids;
	},

	async findImageOptimizationCandidate(imageId: string, currentVersion: number) {
		const client = databaseFactory.getClient();
		const [row] = await client
			.select({
				id: schema.images.id,
				localPath: schema.images.localPath,
				width: schema.images.width,
				height: schema.images.height,
				fileSize: schema.images.fileSize,
			})
			.from(schema.images)
			.where(
				and(
					eq(schema.images.id, imageId),
					or(isNull(schema.images.optimizationVersion), lt(schema.images.optimizationVersion, currentVersion)),
				),
			)
			.limit(1);

		return row;
	},

	async markImageOptimizationVersion(
		imageId: string,
		currentVersion: number,
		values: { width?: number | null; height?: number | null; fileSize?: number | null } = {},
	) {
		await images.update({ primaryId: imageId, values: { optimizationVersion: currentVersion, ...values } });
		// The optimizer rewrites the file in place and may change its dimensions.
		fileReadCache.delete(imageId);
	},

	/**
	 * Every local path an image row claims, normalized. Keyset-paged with an
	 * event-loop hand-back between pages: SQLite reads are synchronous, so
	 * without it one orphan sweep would starve HTTP for its full duration.
	 * Image ids are deliberately not collected here — the purge only needs
	 * the `.cache/` filename prefixes actually on disk, which
	 * `findExistingImageIds` probes instead of a second full-library set.
	 */
	async findAllImageLocalPaths(tx?: DatabaseTransaction): Promise<Set<string>> {
		const client = databaseFactory.getClient({ tx });
		const localPaths = new Set<string>();
		const yieldLoop = createLoopYielder(IMAGE_SWEEP_SLICE_MS);

		await collectKeysetPages({
			pageSize: IMAGE_SWEEP_PAGE_SIZE,
			fetchPage: (cursor) =>
				client
					.select({
						id: schema.images.id,
						localPath: schema.images.localPath,
					})
					.from(schema.images)
					.where(cursor ? gt(schema.images.id, cursor) : undefined)
					.orderBy(asc(schema.images.id))
					.limit(IMAGE_SWEEP_PAGE_SIZE),
			onPage: (rows) => {
				for (const row of rows) {
					if (row.localPath) localPaths.add(normalizePath(row.localPath));
				}
			},
			betweenPages: () => yieldLoop(),
		});

		return localPaths;
	},

	/** Which of the given ids have an image row — the orphan purge's `.cache/` prefix probe. */
	async findExistingImageIds(imageIds: readonly string[]): Promise<Set<string>> {
		if (imageIds.length === 0) return new Set<string>();

		const client = databaseFactory.getClient();
		const existing = await mapChunked(imageIds, async (chunkItems) =>
			client.select({ id: schema.images.id }).from(schema.images).where(inArray(schema.images.id, chunkItems)),
		);

		return new Set(existing.map((row) => row.id));
	},

	/** The image rows of the given ids, for a list answering many owners' images in one read. */
	async findManyByIds(imageIds: readonly string[]) {
		return await images.findByIds({
			ids: [...new Set(imageIds)],
			fields: parseFields({ fields: IMAGE_WIRE_FIELDS }),
		});
	},

	/** The title's owner stable key alone; a batch reads it once and passes it to every `getMetadataTarget` call. */
	async findMetadataOwnerKey(metadataId: string): Promise<string> {
		return (await findMetadataForImage(metadataId)).stableKey;
	},

	async getMetadataTarget(metadataId: string, type: CatalogImageType, ownerStableKey?: string): Promise<ImageOwnerTarget> {
		// A batch caller resolved the owner row once; only the per-type image path
		// is still read here. Single-image callers pass no key and read it too.
		const [owner, currentLocalPath] = await Promise.all([
			ownerStableKey === undefined ? findMetadataForImage(metadataId) : { stableKey: ownerStableKey },
			getImageRepository().findMetadataImagePath(metadataId, type),
		]);

		return { ownerStableKey: owner.stableKey, currentLocalPath };
	},

	async replaceMetadataImage(metadataId: string, type: CatalogImageType, image: PersistedImageInput) {
		await replaceOwnerImage(
			image,
			async (tx) => await findMetadataForImage(metadataId, tx),
			async (_metadata, persisted, tx) => {
				const client = databaseFactory.getClient({ tx });
				// The join table's PK is (metadata_id, image_type, image_id), not
				// (metadata_id, image_type): an upsert on the slot key alone does
				// not exist. DELETE … RETURNING both clears the slot and yields the
				// previous image ids in one statement; the insert then upserts on
				// the real PK so replaying the same image stays a no-op. Do not
				// switch this to UPDATE … RETURNING: SQLite returns the *new*
				// image id, and the previous id is what the stale-row purge needs.
				const previous = await client
					.delete(schema.metadataImages)
					.where(and(eq(schema.metadataImages.metadataId, metadataId), eq(schema.metadataImages.imageType, type)))
					.returning({ imageId: schema.metadataImages.imageId });

				await client
					.insert(schema.metadataImages)
					.values({ metadataId, imageId: persisted.id, imageType: type })
					.onConflictDoUpdate({
						target: [schema.metadataImages.metadataId, schema.metadataImages.imageType, schema.metadataImages.imageId],
						set: { imageId: persisted.id },
					});

				// Only a first poster changes the stored flag: poster→poster swaps
				// keep it set and other slots never touch it. Poster removal is
				// handled by deleteAndReturn.
				if (type === "poster" && previous.length === 0) await refreshHasPoster([metadataId], tx);

				return previous.map((row) => row.imageId);
			},
		);
	},

	/** Target of an owner row that points at one image (season, episode, person). */
	async getSeasonTarget(metadataId: string, seasonId: string, owner?: ImageOwnerRef): Promise<ImageOwnerTarget> {
		const season = owner ?? (await findSeasonOwnedBy(metadataId, seasonId));

		return await ownerTarget(season.stableKey, season.imageId);
	},

	async replaceSeasonImage(metadataId: string, seasonId: string, image: PersistedImageInput) {
		await replaceReferencedImage(
			image,
			async (tx) => await findSeasonOwnedBy(metadataId, seasonId, tx),
			(imageId, tx) => seasonsRepository.update({ primaryId: seasonId, values: { imageId }, tx }),
		);
	},

	async getEpisodeTarget(metadataId: string, episodeId: string, owner?: ImageOwnerRef): Promise<ImageOwnerTarget> {
		const row = owner ?? (await findEpisodeOwnedBy(metadataId, episodeId));

		return await ownerTarget(row.stableKey, row.imageId);
	},

	async replaceEpisodeImage(metadataId: string, episodeId: string, image: PersistedImageInput) {
		await replaceReferencedImage(
			image,
			async (tx) => await findEpisodeOwnedBy(metadataId, episodeId, tx),
			(imageId, tx) => episodesRepository.update({ primaryId: episodeId, values: { imageId }, tx }),
		);
	},

	async getPersonTarget(personId: string): Promise<ImageOwnerTarget> {
		const person = await findPersonForImage(personId);

		return await ownerTarget(person.stableKey, person.imageId);
	},

	async replacePersonImage(personId: string, image: PersistedImageInput) {
		await replaceReferencedImage(
			image,
			async (tx) => await findPersonForImage(personId, tx),
			(imageId, tx) => peopleRepository.update({ primaryId: personId, values: { imageId }, tx }),
		);
	},

	async getProfileAvatarTarget(profileId: string): Promise<ImageOwnerTarget> {
		assertExists(
			await profilesRepository.isExists({ primaryId: profileId }),
			"Profile",
			profileId,
			new DomainError("not_found", `Profile ${profileId} does not exist`, { code: "profile.not_found" }),
		);

		return { ownerStableKey: createLocalStableKey({ namespace: "profile", value: profileId }) };
	},

	async getLibraryTarget(libraryId: string): Promise<ImageOwnerTarget> {
		const library = await findLibraryForImage(libraryId);

		return {
			ownerStableKey: createLocalStableKey({ namespace: "library", value: libraryId }),
			currentLocalPath: await findImagePath(library.imageId),
		};
	},

	async replaceLibraryImage(libraryId: string, image: PersistedImageInput): Promise<{ imageId: string }> {
		const imageId = await replaceOwnerImage(
			image,
			async (tx) => await findLibraryForImage(libraryId, tx),
			async (owner, persisted, tx) => {
				const client = databaseFactory.getClient({ tx });
				await client
					.update(schema.libraries)
					.set({ imageId: persisted.id, updatedAt: new Date() })
					.where(eq(schema.libraries.id, libraryId));

				return owner.imageId ? [owner.imageId] : [];
			},
		);

		return { imageId };
	},

	/** Clears the library image and purges its row when nothing else references it. */
	async clearLibraryImage(libraryId: string): Promise<string | null> {
		const previousImageId = await databaseFactory.transaction(
			async (tx) => {
				const library = await findLibraryForImage(libraryId, tx);
				if (!library.imageId) return null;

				const client = databaseFactory.getClient({ tx });
				await client.update(schema.libraries).set({ imageId: null, updatedAt: new Date() }).where(eq(schema.libraries.id, libraryId));
				await deleteImageIfUnreferenced(library.imageId, tx);

				return library.imageId;
			},
			{ immediate: true },
		);
		if (previousImageId) fileReadCache.delete(previousImageId);

		return previousImageId;
	},

	/** Drops an image row once no owner references it; its file is reaped by the orphan sweep. */
	async deleteImageIfUnreferenced(imageId: string, tx?: DatabaseTransaction): Promise<void> {
		if (tx) {
			await deleteImageIfUnreferenced(imageId, tx);
		} else {
			await databaseFactory.transaction(async (innerTx) => await deleteImageIfUnreferenced(imageId, innerTx), { immediate: true });
		}
		fileReadCache.delete(imageId);
	},

	async replaceProfileAvatar(profileId: string, image: PersistedImageInput): Promise<{ imageId: string; avatarUrl: string }> {
		const { previousImageId: staleImageId, ...replaced } = await databaseFactory.transaction(
			async (tx) => {
				const client = databaseFactory.getClient({ tx });
				const [profile] = await client
					.select({ id: schema.profiles.id, avatarUrl: schema.profiles.avatarUrl })
					.from(schema.profiles)
					.where(eq(schema.profiles.id, profileId))
					.limit(1);
				if (!profile) throw new DomainError("not_found", `Profile ${profileId} does not exist`, { code: "profile.not_found" });

				const persisted = await upsertImage(image, tx);
				const avatarUrl = `${LOCAL_IMAGE_URL_PREFIX}${persisted.id}`;
				await profilesRepository.update({ primaryId: profileId, values: { avatarUrl }, tx });

				// The replaced avatar row (and file) would otherwise leak forever —
				// profiles are not part of the generic owner-collection path.
				let previousImageId: string | undefined;
				if (profile.avatarUrl?.startsWith(LOCAL_IMAGE_URL_PREFIX)) previousImageId = profile.avatarUrl.slice(LOCAL_IMAGE_URL_PREFIX.length);

				if (previousImageId && previousImageId !== persisted.id) {
					await deleteImageIfUnreferenced(previousImageId, tx);
				}

				return { imageId: persisted.id, avatarUrl, previousImageId };
			},
			{ immediate: true },
		);
		// The auth hot path caches the profile for a few seconds; drop it only after the commit
		// so a concurrent read cannot repopulate the cache with the old avatar.
		profilesRepository.invalidateCached(profileId);
		// Same for the upserted row and the replaced avatar file: both are forgotten only once the commit is done.
		fileReadCache.delete(replaced.imageId);
		if (staleImageId) fileReadCache.delete(staleImageId);

		return replaced;
	},

	async findMetadataImagePath(metadataId: string, imageType: CatalogImageType, tx?: DatabaseTransaction) {
		const [row] = await databaseFactory
			.getClient({ tx })
			.select({ localPath: schema.images.localPath })
			.from(schema.metadataImages)
			.innerJoin(schema.images, metadataImageOn)
			.where(and(eq(schema.metadataImages.metadataId, metadataId), eq(schema.metadataImages.imageType, imageType)))
			.limit(1);

		return row?.localPath;
	},

	/** Both title artwork paths in one statement; the first row per type wins, as in `findMetadataImagePath`. */
	async findPosterAndBackdropPaths(metadataId: string, tx?: DatabaseTransaction): Promise<PosterAndBackdropPaths> {
		return await selectPosterAndBackdropPaths(metadataId, tx);
	},
};

export const imageRepository = defineRepository(images, overrides);

/** Methods dispatch through the singleton: the lint rule forbids referencing the const before its definition. */
function getImageRepository() {
	return imageRepository;
}

async function findMetadataForImage(metadataId: string, tx?: DatabaseTransaction) {
	const metadata = await metadataRepository.findById({
		primaryId: metadataId,
		fields: parseFields({ fields: "stableKey" }),
		tx,
	});
	if (!metadata) throw new DomainError("not_found", `Metadata ${metadataId} does not exist`, { code: "metadata.not_found" });

	return metadata;
}

async function findLibraryForImage(libraryId: string, tx?: DatabaseTransaction): Promise<{ imageId: string | null }> {
	const [library] = await databaseFactory
		.getClient({ tx })
		.select({ imageId: schema.libraries.imageId })
		.from(schema.libraries)
		.where(eq(schema.libraries.id, libraryId))
		.limit(1);
	if (!library) throw new DomainError("not_found", `Library ${libraryId} does not exist`, { code: "library.not_found" });

	return library;
}

/**
 * Shared image replacement for an owner row: load the owner (its specific
 * not-found/ownership error stays in the loader), upsert the image, let the
 * owner-specific writer persist the new id, then purge stale image rows that
 * nothing references anymore.
 */
async function replaceOwnerImage<TOwner>(
	image: PersistedImageInput,
	loadOwner: (tx: DatabaseTransaction) => Promise<TOwner>,
	applyImage: (owner: TOwner, persisted: typeof schema.images.$inferSelect, tx: DatabaseTransaction) => Promise<string[]>,
): Promise<string> {
	const { persistedId, staleImageIds } = await databaseFactory.transaction(
		async (tx) => {
			const owner = await loadOwner(tx);
			const persisted = await upsertImage(image, tx);
			const appliedStaleImageIds = await applyImage(owner, persisted, tx);
			for (const staleImageId of appliedStaleImageIds) {
				if (staleImageId !== persisted.id) await deleteImageIfUnreferenced(staleImageId, tx);
			}

			return { persistedId: persisted.id, staleImageIds: appliedStaleImageIds };
		},
		{ immediate: true },
	);
	// Dropped after the commit: a read inside the transaction would cache the row that is about to be deleted or updated.
	fileReadCache.delete(persistedId);
	for (const imageId of staleImageIds) fileReadCache.delete(imageId);

	return persistedId;
}

/**
 * Removes an image row nothing points at anymore (join table or nullable
 * owner pointers). Without this, a replaced image row keeps protecting its
 * file from the orphan purge forever. The file itself is reaped by
 * `purgeOrphanedImages` once the row is gone.
 */
async function deleteImageIfUnreferenced(imageId: string, tx: DatabaseTransaction): Promise<void> {
	const client = databaseFactory.getClient({ tx });
	// The five reference probes ride the DELETE: an image still pointed at by
	// an owner (including another metadata slot) is left untouched, an
	// unreferenced one is removed in one statement. Dropping this guard deletes
	// images that other owners still display.
	await client
		.delete(schema.images)
		.where(and(eq(schema.images.id, imageId), sql`NOT (${isImageReferenced(imageId)})`))
		.returning({ id: schema.images.id });
}

/** One EXISTS probe per referencing table instead of five round-trips per image. */
function isImageReferenced(imageId: string) {
	return sql`(
		EXISTS(SELECT 1 FROM ${schema.metadataImages} WHERE ${schema.metadataImages.imageId} = ${imageId})
		OR EXISTS(SELECT 1 FROM ${schema.seasons} WHERE ${schema.seasons.imageId} = ${imageId})
		OR EXISTS(SELECT 1 FROM ${schema.episodes} WHERE ${schema.episodes.imageId} = ${imageId})
		OR EXISTS(SELECT 1 FROM ${schema.people} WHERE ${schema.people.imageId} = ${imageId})
		OR EXISTS(SELECT 1 FROM ${schema.companies} WHERE ${schema.companies.imageId} = ${imageId})
		OR EXISTS(SELECT 1 FROM ${schema.profiles} WHERE ${schema.profiles.avatarUrl} = ${LOCAL_IMAGE_URL_PREFIX} || ${imageId})
		OR EXISTS(SELECT 1 FROM ${schema.libraries} WHERE ${schema.libraries.imageId} = ${imageId})
	)`;
}

async function findSeasonOwnedBy(metadataId: string, seasonId: string, tx?: DatabaseTransaction) {
	const season = await seasonsRepository.findByPrimaryId({
		primaryId: seasonId,
		fields: parseFields({ fields: "metadataId,imageId,stableKey" }),
		tx,
	});
	if (!season || season.metadataId !== metadataId)
		throw new DomainError("not_found", `Season ${seasonId} does not belong to metadata ${metadataId}`, { code: "season.not_found" });

	return season;
}

async function ownerTarget(stableKey: string, imageId: string | null): Promise<ImageOwnerTarget> {
	return { ownerStableKey: stableKey, currentLocalPath: await findImagePath(imageId) };
}

/** Replaces the single image an owner row points at; the image it held before is purged when unreferenced. */
async function replaceReferencedImage<TOwner extends { imageId: string | null }>(
	image: PersistedImageInput,
	loadOwner: (tx: DatabaseTransaction) => Promise<TOwner>,
	pointOwnerAt: (imageId: string, tx: DatabaseTransaction) => Promise<unknown>,
): Promise<void> {
	await replaceOwnerImage(image, loadOwner, async (owner, persisted, tx) => {
		await pointOwnerAt(persisted.id, tx);

		return owner.imageId ? [owner.imageId] : [];
	});
}

async function findEpisodeOwnedBy(metadataId: string, episodeId: string, tx?: DatabaseTransaction) {
	const client = databaseFactory.getClient({ tx });
	const [row] = await client
		.select({ stableKey: schema.episodes.stableKey, imageId: schema.episodes.imageId })
		.from(schema.episodes)
		.innerJoin(schema.seasons, eq(schema.seasons.id, schema.episodes.seasonId))
		.where(and(eq(schema.episodes.id, episodeId), eq(schema.seasons.metadataId, metadataId)))
		.limit(1);

	if (!row)
		throw new DomainError("not_found", `Episode ${episodeId} does not belong to metadata ${metadataId}`, { code: "episode.not_found" });

	return row;
}

async function findPersonForImage(personId: string, tx?: DatabaseTransaction) {
	const person = await peopleRepository.findByPrimaryId({
		primaryId: personId,
		fields: parseFields({ fields: "stableKey,imageId" }),
		tx,
	});
	if (!person) throw new DomainError("not_found", `Person ${personId} does not exist`, { code: "person.not_found" });

	return person;
}

async function findImagePath(imageId: string | null | undefined, tx?: DatabaseTransaction): Promise<string | undefined> {
	if (!imageId) return undefined;

	const image = await images.findById({ primaryId: imageId, fields: parseFields({ fields: "localPath" }), tx });

	return image?.localPath;
}

async function upsertImage(image: PersistedImageInput, tx?: DatabaseTransaction) {
	// Serialize the select→update/insert so a concurrent upsert cannot race the
	// check and produce a unique-constraint failure.
	if (tx) return await upsertImageOnce(image, tx);

	return await databaseFactory.transaction(async (innerTx) => await upsertImageOnce(image, innerTx));
}

function imageRowValues(image: PersistedImageInput) {
	return {
		localPath: image.localPath,
		contentType: image.contentType,
		width: image.width,
		height: image.height,
		fileSize: image.fileSize,
		optimizationVersion: serverConstants.images.currentOptimizationVersion,
	};
}

async function upsertImageOnce(image: PersistedImageInput, tx: DatabaseTransaction) {
	const values = imageRowValues(image);
	const client = databaseFactory.getClient({ tx });

	try {
		const [persisted] = await client
			.insert(images.table)
			.values({ ...values, stableKey: image.stableKey })
			.onConflictDoUpdate({
				target: images.table.stableKey,
				set: { ...values, stableKey: image.stableKey, updatedAt: new Date() },
			})
			.returning();
		if (persisted) return persisted;
	} catch (error) {
		// `local_path` is unique too: a different stable key owning this path
		// rejects the insert. Resolve that row and update it in place, as before.
		const [byPath] = await client.select().from(images.table).where(eq(images.table.localPath, image.localPath)).limit(1);
		if (!byPath || byPath.stableKey === image.stableKey) throw error;

		const [updated] = await client
			.update(images.table)
			.set({ ...values, stableKey: image.stableKey, updatedAt: new Date() })
			.where(eq(images.table.id, byPath.id))
			.returning();
		if (updated) return updated;
		throw error;
	}

	throw new DomainError("internal", `Failed to save image: ${image.localPath}`, { code: "images.save_failed" });
}
