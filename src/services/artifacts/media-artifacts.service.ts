import { AsyncLocalStorage } from "node:async_hooks";
import { dirname } from "node:path";

import { type PlaybackArtifact, type PlaybackArtifactKind, playbackArtifactKinds, type PlaybackArtifactWrite } from "@reelvault/sdk/common";
import type { ArtifactCreationCandidate } from "@reelvault/sdk/plugin";
import { file } from "bun";

import { serverConfig } from "@/config/server/server.config";
import { MINUTE } from "@/config/server/server.constants";
import type { InferTable } from "@/integrations/drizzle-orm/database.types";
import { forEachChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { createLocalStableKey } from "@/integrations/drizzle-orm/utils/stable-key.utils";
import { isSidecarStorageKey, resolveArtifactPath } from "@/modules/trickplay/trickplay-storage.utils";
import { contentByteSize, writeFileWithRollback } from "@/plugins/shared/plugin.file-record.utils";
import { mediaArtifactsRepository } from "@/repositories/artifacts/media-artifacts.repository";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { PLUGIN_HOOK_NAMES, pluginHookBus } from "@/system/extensions/plugin.hooks";
import { KeyedMutex } from "@/utils/async/concurrency.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { assertExists, DomainError } from "@/utils/errors/domain.errors";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { deleteFile, getFileStats } from "@/utils/filesystem/file.utils";
import { resolveConfinedRealPath } from "@/utils/filesystem/path.utils";
import { suppressWatcherPath } from "@/utils/filesystem/watcher-write-suppression.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { getStorageHealthPort, storageUnavailableError } from "@/utils/storage/storage-health.ports";

type MediaArtifactRow = InferTable<"mediaArtifacts">;

const VALID_ARTIFACT_KINDS: ReadonlySet<string> = new Set(playbackArtifactKinds);

/** A stored artifact row never changes in place; the TTL only bounds an invalidation that was missed. */
const ARTIFACT_ROW_CACHE_TTL_MS = 30 * MINUTE;
const ARTIFACT_ROW_CACHE_MAX_ENTRIES = 5000;

/** A `beforeArtifactCreate` hook may rename the kind, never move the artifact or change its size. */
function assertValidArtifactCandidate(original: ArtifactCreationCandidate, candidate: ArtifactCreationCandidate): void {
	if (candidate.mediaFileId !== original.mediaFileId || candidate.size !== original.size || !VALID_ARTIFACT_KINDS.has(candidate.kind)) {
		throw new DomainError("validation", "beforeArtifactCreate returned an invalid artifact candidate", {
			code: "plugin.artifact_candidate_invalid",
		});
	}
}

/**
 * Optional write gate, called with the owner's resulting byte total. For
 * `write` it runs twice: an advisory pre-check before the plugin hooks,
 * outside the per-owner write lock, and authoritatively under that lock
 * before anything is stored. For `adoptStored` it runs once, under the lock.
 * The gate must be an idempotent read — a gate that reserves space or counts
 * calls would run twice for `write`. Policy stays with the caller: the
 * plugin adapter enforces the per-plugin quota, core generators enforce the
 * core artifacts budget — this service only stores and serves.
 */
export interface ArtifactWriteOptions {
	assertWithinQuota?:
		((ownerId: string, bytesAfterWrite: number, incomingBytes: number, storagePath: string) => void | Promise<void>) | undefined;
	/** Used by the trickplay generator to keep artifact ids and paths stable across database resets. */
	storage?: { artifactId: string; storageKey: string } | undefined;
}

/** A validated write whose hook already ran; storing it is the locked phase. */
interface PreparedArtifactWrite {
	readonly normalizedArtifact: PlaybackArtifactWrite;
	readonly incomingBytes: number;
	readonly id: string;
	readonly storageKey: string;
}

/** An artifact whose file already exists — adoption registers it without rewriting the blob. */
export interface StoredArtifactSpec {
	readonly id: string;
	readonly mediaFileId: string;
	readonly kind: PlaybackArtifactKind;
	readonly contentType: string;
	readonly storageKey: string;
}

/** Adoption of stored blobs may restrict every resolved file to the roots its caller trusts. */
export interface AdoptStoredOptions extends ArtifactWriteOptions {
	readonly allowedRoots?: readonly string[] | undefined;
}

/** The stored artifact kinds; a plugin may ask for a kind the store does not know. */
function toArtifactKind(kind: string): PlaybackArtifactKind | undefined {
	return playbackArtifactKinds.find((candidate) => candidate === kind);
}

/**
 * Shared playback-artifact store (table `media_artifacts`, `data/artifacts/`).
 * Both built-in generators and plugins write here; "plugin artifact" naming
 * only survives at the plugin capability boundary.
 */
class MediaArtifactsService {
	readonly serviceName = "MediaArtifactsService";
	readonly logger = createLogger("MediaArtifactsService");

	/**
	 * Per-owner stored bytes. The artifacts table has no size column, so the
	 * total comes from stat'ing every stored file; trickplay writes dozens of
	 * sprites per title, and recomputing per write made that O(writes x files).
	 * Invalidated on every delete path (the only way stored bytes shrink).
	 */
	private readonly ownerByteTotals = new MemoryCache<number>({ ttlMs: -1, maxSize: 64, name: "artifact-owner-totals" });
	/** The admin storage overview groups the whole artifacts table; poll it at most once per short window. */
	private readonly ownerKindCounts = new MemoryCache<Array<{ pluginId: string; kind: string; count: number }>>({
		ttlMs: 10_000,
		maxSize: 1,
		name: "artifact-owner-kind-counts",
	});
	/**
	 * Rows served by artifact GETs. Every row mutation goes through this service
	 * (delete, write, adoption) and drops its ids; external cleanups call
	 * `invalidateByteTotals`, which clears this too. The TTL bounds a missed one.
	 */
	private readonly artifactRows = new MemoryCache<MediaArtifactRow | undefined>({
		ttlMs: ARTIFACT_ROW_CACHE_TTL_MS,
		maxSize: ARTIFACT_ROW_CACHE_MAX_ENTRIES,
		name: "artifact-rows",
	});
	/** Per-owner write serialisation for the quota check-then-write window. */
	private readonly writeLocks = new KeyedMutex();
	/**
	 * Owners whose hook or locked section is active in the current async chain.
	 * A nested operation on the same owner would queue on the lock it already
	 * waits behind (a self-deadlock until the hook timeout abandons it), so it
	 * fails fast instead; other owners are unaffected.
	 */
	private readonly ownerOperationContext = new AsyncLocalStorage<ReadonlySet<string>>();
	/** Bumped by every byte-total drop; a write publishes its total only if no drop landed while it was in flight. */
	private byteTotalsGeneration = 0;

	async list(mediaFileId: string): Promise<PlaybackArtifact[]> {
		const artifacts = await mediaArtifactsRepository.findByMediaFileId(mediaFileId);

		return artifacts.map((artifact) => this.toPublicArtifact(artifact));
	}

	/** The artifacts of several files grouped by file, newest first per file — one read for the whole batch. */
	async listByMediaFileIds(mediaFileIds: readonly string[]): Promise<Map<string, PlaybackArtifact[]>> {
		const grouped = new Map<string, PlaybackArtifact[]>();
		if (mediaFileIds.length === 0) return grouped;

		const artifacts = await mediaArtifactsRepository.findByMediaFileIds(mediaFileIds);
		for (const artifact of artifacts) {
			const publicArtifact = this.toPublicArtifact(artifact);
			const existing = grouped.get(artifact.mediaFileId);
			if (existing) existing.push(publicArtifact);
			else grouped.set(artifact.mediaFileId, [publicArtifact]);
		}

		return grouped;
	}

	async write(ownerId: string, artifact: PlaybackArtifactWrite, options?: ArtifactWriteOptions): Promise<PlaybackArtifact> {
		this.assertNotReentrantOwner(ownerId);
		// The hook runs before the owner's lock is taken (see prepareWrite); the
		// quota check reads-then-writes the cached byte total, so storing stays
		// serialised per owner under runOwnerLocked.
		const prepared = await this.prepareWrite(ownerId, artifact, options);
		const publicArtifact = await this.runOwnerLocked(ownerId, async () => await this.storePreparedWrite(ownerId, prepared, options));

		// Published after the lock is released: event handlers are detached, and
		// a handler started inside the locked section would inherit this owner's
		// operation context forever, so its later operations on this owner would
		// be refused as reentrant long after the lock was freed.
		pluginEventBus.publish("artifact.created", {
			mediaFileId: publicArtifact.mediaFileId,
			artifactId: publicArtifact.id,
			artifactType: publicArtifact.kind,
		});

		return publicArtifact;
	}

	private async prepareWrite(
		ownerId: string,
		artifact: PlaybackArtifactWrite,
		options?: ArtifactWriteOptions,
	): Promise<PreparedArtifactWrite> {
		if (typeof artifact !== "object") {
			throw new DomainError("validation", `Artifact owner '${ownerId}' write failed: artifact must be an object.`, {
				code: "artifact.invalid_request",
			});
		}

		if (!artifact.mediaFileId || typeof artifact.mediaFileId !== "string") {
			throw new DomainError("validation", `Artifact owner '${ownerId}' write failed: missing or invalid 'mediaFileId'.`, {
				code: "artifact.invalid_request",
			});
		}

		if (!VALID_ARTIFACT_KINDS.has(artifact.kind)) {
			throw new DomainError(
				"validation",
				`Artifact owner '${ownerId}' write failed: invalid kind '${artifact.kind}'. Supported kinds: ${playbackArtifactKinds.join(", ")}.`,
				{ code: "artifact.invalid_request" },
			);
		}

		this.assertAllowedContentType(artifact.contentType, ownerId);

		const incomingBytes = contentByteSize(artifact.content);
		this.assertArtifactSize(incomingBytes, ownerId);

		const id = options?.storage?.artifactId ?? crypto.randomUUID();
		const storageKey = options?.storage?.storageKey ?? `${artifact.mediaFileId}/${id}`;

		// Advisory pre-check before any hook runs: a write the quota gate or the
		// media existence check will reject must not pay for (or trigger the side
		// effects of) the plugin hook chain. Both gates are idempotent reads, and
		// a hook may rename kind/contentType but never mediaFileId or size
		// (assertValidArtifactCandidate), so the values checked here stay valid;
		// storePreparedWrite re-evaluates them authoritatively under the lock.
		await this.assertArtifactWriteAllowed(ownerId, artifact.mediaFileId, incomingBytes, this.storagePath(storageKey), options);

		const original = { mediaFileId: artifact.mediaFileId, kind: artifact.kind, contentType: artifact.contentType, size: incomingBytes };
		// The hook runs here, before the owner's lock is taken, in the owner's
		// operation context: a hook deleting or writing this owner's artifacts
		// fails fast (assertNotReentrantOwner) instead of deadlocking on the
		// lock, and no abandoned hook handler can delete the artifact this
		// write is about to store.
		const candidate = await this.runInOwnerContext(
			ownerId,
			async () => await pluginHookBus.run(PLUGIN_HOOK_NAMES.artifactCreate, original),
		);
		// Identity (no hook ran, or every hook kept the candidate): the kind and
		// content-type checks above already ran on these exact values.
		let normalizedArtifact = artifact;
		if (candidate !== original) {
			assertValidArtifactCandidate(original, candidate);
			// A hook may normalize the type, but only to another one the store serves.
			this.assertAllowedContentType(candidate.contentType, ownerId);
			normalizedArtifact = { ...artifact, kind: candidate.kind, contentType: candidate.contentType };
		}

		return { normalizedArtifact, incomingBytes, id, storageKey };
	}

	private async storePreparedWrite(
		ownerId: string,
		prepared: PreparedArtifactWrite,
		options?: ArtifactWriteOptions,
	): Promise<PlaybackArtifact> {
		const { normalizedArtifact, incomingBytes, id, storageKey } = prepared;
		const artifactPath = this.storagePath(storageKey);

		// Gate before any side effect inside the lock: a rejected write must not
		// touch the media row or leave a file behind. The generation is captured
		// before the base read so a byte-total drop landing while this write is
		// in flight (an external cleanup) suppresses the publish below instead
		// of resurrecting the stale base.
		const byteTotalGeneration = this.byteTotalsGeneration;
		const bytesAfterWrite = await this.assertArtifactWriteAllowed(
			ownerId,
			normalizedArtifact.mediaFileId,
			incomingBytes,
			artifactPath,
			options,
		);

		const stableKey = createLocalStableKey({ namespace: "media-artifact", value: `${ownerId}:${storageKey}` });
		if (isSidecarStorageKey(storageKey)) suppressWatcherPath(artifactPath);
		const artifactDirectory = dirname(artifactPath);
		// awaits: sequential — the directory exists before the artifact is written there
		await createDirectory(artifactDirectory);

		const storedRows = await writeFileWithRollback(this.storagePath(storageKey), normalizedArtifact.content, () =>
			mediaArtifactsRepository.insertReturning({
				values: {
					id,
					mediaFileId: normalizedArtifact.mediaFileId,
					pluginId: ownerId,
					stableKey,
					kind: normalizedArtifact.kind,
					contentType: normalizedArtifact.contentType,
					storageKey,
				},
			}),
		);

		const storedArtifact = storedRows[0];
		if (!storedArtifact)
			throw new DomainError("internal", `Artifact owner '${ownerId}' write failed: artifact '${id}' could not be saved.`, {
				code: "artifact.save_failed",
			});

		// Only now are the bytes actually stored — a rejected or rolled-back write
		// must not poison the cached total.
		this.publishByteTotal(ownerId, byteTotalGeneration, bytesAfterWrite);
		this.ownerKindCounts.clear();
		// A regeneration reuses the id; a row cached before this insert must not survive it.
		this.artifactRows.delete(id);

		return this.toPublicArtifact(storedArtifact);
	}

	/**
	 * The quota gate plus the media existence check, in that order. Runs as
	 * an advisory pre-check before the plugin hooks (prepareWrite) and again
	 * authoritatively under the owner's lock (storePreparedWrite); both
	 * production gates are idempotent reads, so evaluating twice changes only
	 * the outcome for a write rejected in the window between the evaluations.
	 */
	private async assertArtifactWriteAllowed(
		ownerId: string,
		mediaFileId: string,
		incomingBytes: number,
		artifactPath: string,
		options?: ArtifactWriteOptions,
	): Promise<number> {
		const bytesAfterWrite = (await this.getStoredBytes(ownerId)) + incomingBytes;
		// awaits: sequential — the quota gate passes before the media row is read
		await options?.assertWithinQuota?.(ownerId, bytesAfterWrite, incomingBytes, artifactPath);

		const mediaFileExists = await mediaRepository.isExists({ primaryId: mediaFileId });
		assertExists(
			mediaFileExists,
			"Media file",
			mediaFileId,
			new DomainError("not_found", `Artifact owner '${ownerId}' write failed: media file '${mediaFileId}' was not found.`, {
				code: "artifact.not_found",
			}),
		);

		return bytesAfterWrite;
	}

	/**
	 * Registers artifacts whose blobs are already on disk. Used when a fresh
	 * database re-imports a library: the previews survive under their path key,
	 * only their rows need to be recreated. No hook runs and no blob is touched.
	 */
	async adoptStored(ownerId: string, specs: readonly StoredArtifactSpec[], options?: AdoptStoredOptions): Promise<PlaybackArtifact[]> {
		if (specs.length === 0) return [];

		return await this.runOwnerLocked(ownerId, async () => {
			let incomingBytes = 0;
			const specSizesById = new Map<string, number>();
			for (const spec of specs) {
				if (!toArtifactKind(spec.kind)) {
					throw new DomainError("validation", `Artifact owner '${ownerId}' adoption failed: invalid kind '${spec.kind}'.`, {
						code: "artifact.invalid_request",
					});
				}
				this.assertAllowedContentType(spec.contentType, ownerId);
				const storagePath = this.storagePath(spec.storageKey);
				// awaits: sequential — confinement runs before the file is read
				await this.assertStoredPathConfined(storagePath, options?.allowedRoots);
				const stats = await getFileStats(storagePath);
				if (!stats?.isFile()) {
					throw new DomainError("not_found", `Artifact owner '${ownerId}' adoption failed: stored file is missing.`, {
						code: "artifact.file_missing",
					});
				}
				incomingBytes += stats.size;
				if (!specSizesById.has(spec.id)) specSizesById.set(spec.id, stats.size);
			}

			const byteTotalGeneration = this.byteTotalsGeneration;
			const baseBytes = await this.getStoredBytes(ownerId);
			const bytesAfterWrite = baseBytes + incomingBytes;
			// awaits: sequential — the quota gate must pass before any row is inserted
			await options?.assertWithinQuota?.(ownerId, bytesAfterWrite, incomingBytes, this.storagePath(specs[0]?.storageKey ?? ""));

			const rows = await mediaArtifactsRepository.insertReturning({
				values: specs.map((spec) => ({
					id: spec.id,
					stableKey: createLocalStableKey({ namespace: "media-artifact", value: `${ownerId}:${spec.storageKey}` }),
					mediaFileId: spec.mediaFileId,
					pluginId: ownerId,
					kind: spec.kind,
					contentType: spec.contentType,
					storageKey: spec.storageKey,
				})),
				onConflict: "doNothing",
			});
			// Only rows actually inserted added bytes: a retry/re-adopt whose rows
			// already exist inserts nothing and must not inflate the cached total.
			let insertedBytes = 0;
			for (const row of rows) insertedBytes += specSizesById.get(row.id) ?? 0;
			this.publishByteTotal(ownerId, byteTotalGeneration, baseBytes + insertedBytes);
			this.ownerKindCounts.clear();
			for (const spec of specs) this.artifactRows.delete(spec.id);

			return rows.map((row) => this.toPublicArtifact(row));
		});
	}

	/** Artifact rows per owner and kind, for the admin overview. */
	async countByOwnerAndKind(): Promise<Array<{ pluginId: string; kind: string; count: number }>> {
		return await this.ownerKindCounts.getOrSet("counts", () => mediaArtifactsRepository.countByOwnerAndKind());
	}

	/** When scoped, an owner may only delete its own artifacts of that kind. */
	async deleteByMediaFileIdAndKind(mediaFileId: string, kind: string, ownerId?: string): Promise<number> {
		const { artifacts } = await this.deleteByMediaFileIdsAndKind([mediaFileId], kind, ownerId);

		return artifacts;
	}

	/** Deletes specific artifacts of one media file; the caller captured the IDs it owns. */
	async deleteByIds(mediaFileId: string, artifactIds: readonly string[]): Promise<number> {
		if (artifactIds.length === 0) return 0;

		const wanted = new Set(artifactIds);
		const rows = await mediaArtifactsRepository.findByMediaFileId(mediaFileId);
		const matching = rows.filter((row) => wanted.has(row.id));
		if (matching.length === 0) return 0;

		await this.deleteArtifacts(matching);

		return matching.length;
	}

	/** Stored bytes of specific artifacts, for a replacement that will reclaim them. */
	async getStoredBytesByIds(mediaFileId: string, artifactIds: readonly string[]): Promise<number> {
		if (artifactIds.length === 0) return 0;

		const wanted = new Set(artifactIds);
		const rows = (await mediaArtifactsRepository.findByMediaFileId(mediaFileId)).filter((row) => wanted.has(row.id));

		return await this.sumStoredBytes(rows);
	}

	/**
	 * Removes the artifacts of several files in one read and one delete batch —
	 * a bulk request over many files used to read and delete them file by file.
	 * Returns how many artifacts were removed and which files carried them.
	 */
	async deleteByMediaFileIdsAndKind(
		mediaFileIds: readonly string[],
		kind: string,
		ownerId?: string,
	): Promise<{ artifacts: number; mediaFileIds: string[] }> {
		const artifactKind = toArtifactKind(kind);
		if (!artifactKind) return { artifacts: 0, mediaFileIds: [] };

		const matching = await mediaArtifactsRepository.findByMediaFileIdsAndKind(mediaFileIds, artifactKind, ownerId);
		if (matching.length === 0) return { artifacts: 0, mediaFileIds: [] };

		await this.deleteArtifacts(matching);

		return { artifacts: matching.length, mediaFileIds: [...new Set(matching.map((artifact) => artifact.mediaFileId))] };
	}

	/** Which of the given files carry artifacts of that kind, and how many — one read, not a row read per file. */
	async countByMediaFileIdsAndKind(
		mediaFileIds: readonly string[],
		kind: string,
		ownerId?: string,
	): Promise<{ artifacts: number; mediaFileIds: string[] }> {
		if (mediaFileIds.length === 0) return { artifacts: 0, mediaFileIds: [] };

		const artifactKind = toArtifactKind(kind);
		if (!artifactKind) return { artifacts: 0, mediaFileIds: [] };

		const matching = await mediaArtifactsRepository.findByMediaFileIdsAndKind(mediaFileIds, artifactKind, ownerId);

		return { artifacts: matching.length, mediaFileIds: [...new Set(matching.map((artifact) => artifact.mediaFileId))] };
	}

	private async deleteArtifacts(matching: Array<{ id: string; storageKey: string; pluginId: string }>): Promise<void> {
		const byOwner = new Map<string, Array<{ id: string; storageKey: string }>>();
		for (const artifact of matching) {
			const owned = byOwner.get(artifact.pluginId);
			if (owned) owned.push(artifact);
			else byOwner.set(artifact.pluginId, [artifact]);
		}

		try {
			for (const [ownerId, artifacts] of byOwner) {
				// Holds the owner's write lock like a write does: a write that read its byte
				// base before this deletion must not publish base + incoming over the
				// invalidation below and resurrect the deleted bytes in the cached total.
				await this.runOwnerLocked(ownerId, async () => {
					try {
						// awaits: sequential — rows go first; a file is removed only once no row points at it
						await forEachChunked(
							artifacts.map((artifact) => artifact.id),
							async (ids) => {
								await mediaArtifactsRepository.delete({ ids });
								for (const id of ids) this.artifactRows.delete(id);
							},
						);
						await this.removeStorageFiles(artifacts.map((artifact) => artifact.storageKey));
					} finally {
						// Stored bytes may have shrank even when a later step failed — a
						// partial deletion must not leave the stale total cached.
						this.dropByteTotal(ownerId);
					}
				});
			}
		} finally {
			this.ownerKindCounts.clear();
		}
	}

	async findFile(mediaFileId: string, artifactId: string): Promise<{ artifact: PlaybackArtifact; file: Blob } | null> {
		const artifact = await this.artifactRows.getOrSet(artifactId, async () => await mediaArtifactsRepository.findById(artifactId));
		if (!artifact || artifact.mediaFileId !== mediaFileId) return null;

		const artifactPath = this.storagePath(artifact.storageKey);
		// A dead mount must not read as a missing artifact: the bounded stat below
		// cannot tell the two apart, so a degraded root fails loudly first.
		if (getStorageHealthPort()?.isRootDegraded(artifactPath)) throw storageUnavailableError(artifactPath);
		// One bounded stat serves both the early not-found answer and the isFile check below.
		const stats = await getFileStats(artifactPath);
		if (!stats?.isFile()) return null;
		let allowedRoots: readonly string[] = [serverConfig.paths.artifacts];
		if (isSidecarStorageKey(artifact.storageKey)) {
			allowedRoots = (await librariesRepository.findActiveLibraryPathsCached()).map((libraryPath) => libraryPath.path);
		}
		const confined = await resolveConfinedRealPath(artifactPath, allowedRoots);
		if (confined.status !== "confined") return null;
		// A symlinked artifact resolves elsewhere; only then is a second stat needed.
		if (confined.path !== artifactPath && !(await getFileStats(confined.path))?.isFile()) return null;

		return { artifact: this.toPublicArtifact(artifact), file: file(confined.path) };
	}

	/** Removes every artifact row and file an owner ever produced — used on plugin uninstall so no orphans remain. */
	async removeForOwner(ownerId: string): Promise<number> {
		const artifacts = await mediaArtifactsRepository.findByPluginId(ownerId);
		if (artifacts.length === 0) return 0;

		await this.deleteArtifacts(artifacts);

		return artifacts.length;
	}

	async removeStorageFiles(storageKeys: readonly string[]): Promise<void> {
		await mapConcurrent(storageKeys, serverConfig.plugins.artifacts.cleanupConcurrency, (storageKey) => {
			const storagePath = this.storagePath(storageKey);
			if (isSidecarStorageKey(storageKey)) suppressWatcherPath(storagePath);

			return deleteFile(storagePath);
		});
	}

	/**
	 * Removes one artifact file and reports whether it is gone afterwards:
	 * already-missing counts as removed (a retry after a partial cleanup), a
	 * file that refused deletion does not — the scanner cleanup keeps the
	 * media record of the latter for the next scan.
	 */
	async removeStorageFile(storageKey: string): Promise<boolean> {
		const storagePath = this.storagePath(storageKey);
		if (isSidecarStorageKey(storageKey)) suppressWatcherPath(storagePath);
		if (await deleteFile(storagePath)) return true;

		return (await getFileStats(storagePath)) === null;
	}

	/** Stored bytes for one owner (cached; computed by stat'ing its files on a miss). */
	async getStoredBytes(ownerId: string): Promise<number> {
		// Warm hit (a cached 0 included): return it without a getOrSet promise.
		const cached = this.ownerByteTotals.peek(ownerId);
		if (cached !== undefined) return cached;

		return await this.ownerByteTotals.getOrSet(ownerId, async () => await this.computeOwnerByteTotal(ownerId));
	}

	/**
	 * Drops cached per-owner byte totals after files were removed outside this
	 * service (scanner stale-artifact cleanup, media/metadata/library delete).
	 * Without it the cache keeps counting deleted bytes and later writes are
	 * rejected with a quota/budget error while the owner is under its limit.
	 *
	 * Takes the same per-owner lock as writes and deletions: an invalidation
	 * landing while a write is in flight queues behind it, so the write's
	 * published total is dropped right after instead of resurrecting bytes the
	 * external cleanup already removed. Without named owners, the cached
	 * owners are the lock targets (an owner whose total is not cached has
	 * nothing to drop; the generation bump in the final clear also suppresses
	 * a publish from a write that started before this call).
	 */
	async invalidateByteTotals(ownerIds?: readonly string[]): Promise<void> {
		const targets = new Set(ownerIds ?? this.ownerByteTotals.keys());
		if (!ownerIds) {
			for (const activeOwnerId of this.ownerOperationContext.getStore() ?? []) targets.add(activeOwnerId);
		}
		for (const ownerId of targets) this.assertNotReentrantOwner(ownerId);

		for (const ownerId of targets) {
			await this.runOwnerLocked(ownerId, () => {
				this.dropByteTotal(ownerId);
			});
		}

		// Every caller removes rows outside this service, so the overview's
		// owner/kind counts and the GET row cache moved too.
		this.ownerKindCounts.clear();
		this.artifactRows.clear();
		if (!ownerIds) this.dropAllByteTotals();
	}

	private assertNotReentrantOwner(ownerId: string): void {
		if (!this.ownerOperationContext.getStore()?.has(ownerId)) return;

		throw new DomainError("conflict", `Artifact owner '${ownerId}' cannot run inside that owner's artifact hook or locked section`, {
			code: "artifact.reentrant_call",
		});
	}

	private async runInOwnerContext<T>(ownerId: string, operation: () => Promise<T>): Promise<T> {
		const activeOwners = new Set(this.ownerOperationContext.getStore());
		activeOwners.add(ownerId);

		return await this.ownerOperationContext.run(activeOwners, operation);
	}

	/** The owner's lock plus its reentrancy context; every locked artifact section goes through here. */
	private async runOwnerLocked<T>(ownerId: string, operation: () => T | Promise<T>): Promise<T> {
		this.assertNotReentrantOwner(ownerId);

		return await this.runInOwnerContext(ownerId, async () => await this.writeLocks.runExclusive(ownerId, async () => await operation()));
	}

	private dropByteTotal(ownerId: string): void {
		this.byteTotalsGeneration++;
		this.ownerByteTotals.delete(ownerId);
	}

	private dropAllByteTotals(): void {
		this.byteTotalsGeneration++;
		this.ownerByteTotals.clear();
	}

	/**
	 * Publishes a write's total unless a drop landed after the base was read:
	 * then the stale base must not be resurrected — the total stays uncached
	 * and the next read recomputes it from the rows that remain.
	 */
	private publishByteTotal(ownerId: string, generation: number, total: number): void {
		if (generation === this.byteTotalsGeneration) {
			this.ownerByteTotals.set(ownerId, total);

			return;
		}

		this.ownerByteTotals.delete(ownerId);
	}

	private toPublicArtifact(artifact: MediaArtifactRow): PlaybackArtifact {
		return {
			id: artifact.id,
			mediaFileId: artifact.mediaFileId,
			pluginId: artifact.pluginId,
			kind: artifact.kind,
			url: `/v1/media-files/${artifact.mediaFileId}/artifacts/${artifact.id}`,
			contentType: artifact.contentType,
			createdAt: artifact.createdAt.toISOString(),
		};
	}

	/** Resolves a stored key to its file, used by cleanup after an external row delete. */
	resolvePath(storageKey: string): string {
		return this.storagePath(storageKey);
	}

	private storagePath(storageKey: string): string {
		return resolveArtifactPath(storageKey);
	}

	/** A caller that names allowed roots never adopts a blob that resolves outside them. */
	private async assertStoredPathConfined(storagePath: string, allowedRoots: readonly string[] | undefined): Promise<void> {
		if (!allowedRoots || allowedRoots.length === 0) return;
		const real = await resolveConfinedRealPath(storagePath, allowedRoots);
		if (real.status !== "escaped") return;

		throw new DomainError("internal", "Artifact adoption failed: stored file escapes its allowed root", {
			code: "artifact.invalid_storage_key",
		});
	}

	private assertAllowedContentType(contentType: string, ownerId: string): void {
		const allowed = serverConfig.plugins.artifacts.allowedContentTypes;
		if (!allowed.includes(contentType)) {
			throw new DomainError(
				"validation",
				`Artifact owner '${ownerId}' write failed: content type '${contentType}' is not allowed. Supported: ${allowed.join(", ")}.`,
				{ code: "artifact.invalid_content_type" },
			);
		}
	}

	private assertArtifactSize(size: number, ownerId: string): void {
		if (size > serverConfig.plugins.artifacts.maxSizeBytes) {
			throw new DomainError(
				"validation",
				`Artifact owner '${ownerId}' size (${(size / 1024 / 1024).toFixed(2)} MB) exceeds the maximum allowed limit of ${(serverConfig.plugins.artifacts.maxSizeBytes / 1024 / 1024).toFixed(2)} MB (${serverConfig.plugins.artifacts.maxSizeBytes} bytes).`,
				{ code: "artifact.too_large" },
			);
		}
	}

	/** Stats every stored file of one owner (bounded parallel). */
	private async computeOwnerByteTotal(ownerId: string): Promise<number> {
		return await this.sumStoredBytes(await mediaArtifactsRepository.findByPluginId(ownerId));
	}

	/** Sums the on-disk size of the given artifact rows (bounded parallel). */
	private async sumStoredBytes(artifacts: readonly MediaArtifactRow[]): Promise<number> {
		const sizes = await mapConcurrent(artifacts, serverConfig.plugins.artifacts.cleanupConcurrency, (artifact) =>
			getFileStats(this.storagePath(artifact.storageKey)),
		);

		return sizes.reduce((total, stats) => total + (stats?.size ?? 0), 0);
	}
}

export const mediaArtifactsService = new MediaArtifactsService();
