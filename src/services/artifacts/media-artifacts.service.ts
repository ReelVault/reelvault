import { dirname } from "node:path";
import { type PlaybackArtifact, type PlaybackArtifactKind, type PlaybackArtifactWrite, playbackArtifactKinds } from "@reelvault/sdk/common";
import type { ArtifactCreationCandidate } from "@reelvault/sdk/plugin";
import { file } from "bun";
import { serverConfig } from "@/config/server/server.config";
import type { InferTable } from "@/integrations/drizzle-orm/database.types";
import { forEachChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { createLocalStableKey } from "@/integrations/drizzle-orm/utils/stable-key.utils";
import { isSidecarStorageKey, resolveArtifactPath } from "@/modules/trickplay/trickplay-storage.utils";
import { contentByteSize, writeFileWithRollback } from "@/plugins/shared/plugin.file-record.utils";
import { mediaArtifactsRepository } from "@/repositories/artifacts/media-artifacts.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { PLUGIN_HOOK_NAMES, pluginHookBus } from "@/system/extensions/plugin.hooks";
import { KeyedMutex } from "@/utils/async/concurrency.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { assertExists, DomainError } from "@/utils/errors/domain.errors";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { boundedFileExists, deleteFile, getFileStats } from "@/utils/filesystem/file.utils";
import { resolveConfinedRealPath } from "@/utils/filesystem/path.utils";
import { suppressWatcherPath } from "@/utils/filesystem/watcher-write-suppression.utils";
import { createLogger } from "@/utils/logging/logger.utils";

type MediaArtifactRow = InferTable<"mediaArtifacts">;

const VALID_ARTIFACT_KINDS: ReadonlySet<string> = new Set(playbackArtifactKinds);

/** A `beforeArtifactCreate` hook may rename the kind, never move the artifact or change its size. */
function assertValidArtifactCandidate(original: ArtifactCreationCandidate, candidate: ArtifactCreationCandidate): void {
	if (candidate.mediaFileId !== original.mediaFileId || candidate.size !== original.size || !VALID_ARTIFACT_KINDS.has(candidate.kind)) {
		throw new DomainError("validation", "beforeArtifactCreate returned an invalid artifact candidate", {
			code: "plugin.artifact_candidate_invalid",
		});
	}
}

/**
 * Optional write gate, evaluated under the per-owner write lock with the
 * owner's resulting byte total. Policy stays with the caller: the plugin
 * adapter enforces the per-plugin quota, core generators enforce the core
 * artifacts budget — this service only stores and serves.
 */
export interface ArtifactWriteOptions {
	assertWithinQuota?:
		| ((ownerId: string, bytesAfterWrite: number, incomingBytes: number, storagePath: string) => void | Promise<void>)
		| undefined;
	/** Used by the trickplay generator to keep artifact ids and paths stable across database resets. */
	storage?: { artifactId: string; storageKey: string } | undefined;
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
	/** Per-owner write serialisation for the quota check-then-write window. */
	private readonly writeLocks = new KeyedMutex();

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
		// The quota/budget check reads-then-writes the cached byte total; serialise
		// writes per owner so two concurrent artifacts cannot both pass against the
		// same base and overshoot the cap (or poison the cached total).
		return await this.writeLocks.runExclusive(ownerId, async () => await this.writeUnlocked(ownerId, artifact, options));
	}

	private async writeUnlocked(ownerId: string, artifact: PlaybackArtifactWrite, options?: ArtifactWriteOptions): Promise<PlaybackArtifact> {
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
		const artifactPath = this.storagePath(storageKey);

		// Gate before any side effect: a rejected write must not run plugin hooks,
		// touch the media row or leave a file behind.
		const bytesAfterWrite = (await this.getStoredBytes(ownerId)) + incomingBytes;
		await options?.assertWithinQuota?.(ownerId, bytesAfterWrite, incomingBytes, artifactPath);

		const original = { mediaFileId: artifact.mediaFileId, kind: artifact.kind, contentType: artifact.contentType, size: incomingBytes };
		const candidate = await pluginHookBus.run(PLUGIN_HOOK_NAMES.artifactCreate, original);
		// Identity (no hook ran, or every hook kept the candidate): the kind and
		// content-type checks above already ran on these exact values.
		let normalizedArtifact = artifact;
		if (candidate !== original) {
			assertValidArtifactCandidate(original, candidate);
			// A hook may normalize the type, but only to another one the store serves.
			this.assertAllowedContentType(candidate.contentType, ownerId);
			normalizedArtifact = { ...artifact, kind: candidate.kind, contentType: candidate.contentType };
		}

		const mediaFileExists = await mediaRepository.isExists({ primaryId: normalizedArtifact.mediaFileId });
		assertExists(
			mediaFileExists,
			"Media file",
			normalizedArtifact.mediaFileId,
			new DomainError(
				"not_found",
				`Artifact owner '${ownerId}' write failed: media file '${normalizedArtifact.mediaFileId}' was not found.`,
				{ code: "artifact.not_found" },
			),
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
		this.ownerByteTotals.set(ownerId, bytesAfterWrite);
		this.ownerKindCounts.clear();

		const publicArtifact = this.toPublicArtifact(storedArtifact);
		pluginEventBus.publish("artifact.created", {
			mediaFileId: normalizedArtifact.mediaFileId,
			artifactId: publicArtifact.id,
			artifactType: publicArtifact.kind,
		});

		return publicArtifact;
	}

	/**
	 * Registers artifacts whose blobs are already on disk. Used when a fresh
	 * database re-imports a library: the previews survive under their path key,
	 * only their rows need to be recreated. No hook runs and no blob is touched.
	 */
	async adoptStored(ownerId: string, specs: readonly StoredArtifactSpec[], options?: AdoptStoredOptions): Promise<PlaybackArtifact[]> {
		if (specs.length === 0) return [];

		return await this.writeLocks.runExclusive(ownerId, async () => {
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
			this.ownerByteTotals.set(ownerId, baseBytes + insertedBytes);
			this.ownerKindCounts.clear();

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

		for (const [ownerId, artifacts] of byOwner) {
			// Holds the owner's write lock like a write does: a write that read its byte
			// base before this deletion must not publish base + incoming over the
			// invalidation below and resurrect the deleted bytes in the cached total.
			await this.writeLocks.runExclusive(ownerId, async () => {
				// awaits: sequential — rows go first; a file is removed only once no row points at it
				await forEachChunked(
					artifacts.map((artifact) => artifact.id),
					async (ids) => {
						await mediaArtifactsRepository.delete({ ids });
					},
				);
				await this.removeStorageFiles(artifacts.map((artifact) => artifact.storageKey));

				// Stored bytes shrank — the cached total is stale.
				this.ownerByteTotals.delete(ownerId);
			});
		}
		this.ownerKindCounts.clear();
	}

	async findFile(mediaFileId: string, artifactId: string): Promise<{ artifact: PlaybackArtifact; file: Blob } | null> {
		const artifact = await mediaArtifactsRepository.findById(artifactId);
		if (!artifact || artifact.mediaFileId !== mediaFileId) return null;

		const artifactPath = this.storagePath(artifact.storageKey);
		if (!(await boundedFileExists(artifactPath))) return null;

		return { artifact: this.toPublicArtifact(artifact), file: file(artifactPath) };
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
	 */
	invalidateByteTotals(ownerIds?: readonly string[]): void {
		// Every caller removes rows outside this service, so the overview's
		// owner/kind counts moved too.
		this.ownerKindCounts.clear();
		if (!ownerIds) {
			this.ownerByteTotals.clear();

			return;
		}

		for (const ownerId of ownerIds) this.ownerByteTotals.delete(ownerId);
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
