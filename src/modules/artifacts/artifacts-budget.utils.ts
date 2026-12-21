import { dirname, resolve } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { withTimeout } from "@/utils/async/promise.utils";
import { MIB } from "@/utils/bytes/bytes.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { DomainError } from "@/utils/errors/domain.errors";
import { getFileStats, statfsWithTimeout } from "@/utils/filesystem/file.utils";
import { clamp } from "@/utils/math/math.utils";

const GIBIBYTE = 1024 * MIB;
/** Auto budget (`coreMaxStorageGb = 0`): share of the artifacts volume capacity. */
const AUTO_BUDGET_CAPACITY_RATIO = 0.05;
const AUTO_BUDGET_MIN_BYTES = 5 * GIBIBYTE;
const AUTO_BUDGET_MAX_BYTES = 100 * GIBIBYTE;
/** Hard floor: writes stop before artifacts can take the last gigabyte of the volume. */
const MIN_FREE_BYTES = GIBIBYTE;
const VOLUME_CACHE_TTL_MS = 30_000;
/** Bounded like the volume cache: a write burst may resolve hundreds of distinct artifact paths per TTL. */
const ANCESTOR_CACHE_MAX_SIZE = 1024;
/** One volume reading's deadline: far above a normal `statfs`, far below the cache TTL poisoning window. */
const VOLUME_STATFS_TIMEOUT_MS = 2_000;
/** The cache load deadline stays above the reading deadline it contains, so a hung loader is dropped, never wedged in `pending`. */
const VOLUME_CACHE_LOAD_TIMEOUT_MS = 5_000;

interface ArtifactsVolume {
	totalBytes: number;
	freeBytes: number;
}

interface VolumeStatfs {
	blocks: number;
	bsize: number;
	bavail: number;
}

type VolumeStatfsReader = (path: string) => Promise<VolumeStatfs>;

const defaultVolumeStatfsReader: VolumeStatfsReader = (target) => statfsWithTimeout(target, VOLUME_STATFS_TIMEOUT_MS);

/** Keyed by volume root: sidecar previews can live on a library disk, not the central artifacts one. */
const volumeCache = new MemoryCache<ArtifactsVolume>({
	ttlMs: VOLUME_CACHE_TTL_MS,
	maxSize: 8,
	name: "artifacts-volume",
	loadTimeoutMs: VOLUME_CACHE_LOAD_TIMEOUT_MS,
});

/**
 * Nearest existing ancestor per probed path. Every core write reads its volume
 * twice (the auto budget and the free-space gate), and a path's ancestor does
 * not change while its volume reading is cached, so the walk runs once per TTL.
 */
const ancestorCache = new MemoryCache<string>({
	ttlMs: VOLUME_CACHE_TTL_MS,
	maxSize: ANCESTOR_CACHE_MAX_SIZE,
	name: "artifacts-volume-ancestors",
});

function budgetError(message: string, details: Record<string, number>): DomainError {
	return new DomainError("validation", message, { code: "artifact.storage_budget_exceeded", details });
}

/** True for the core-budget gate error — core writers use it to skip instead of failing. */
export function isStorageBudgetError(error: unknown): boolean {
	return error instanceof DomainError && error.category === "validation" && error.code === "artifact.storage_budget_exceeded";
}

/** Auto budget formula: 5% of the volume capacity clamped to 5–100 GB. */
export function computeAutoBudgetBytes(volumeTotalBytes: number): number {
	return clamp(Math.round(volumeTotalBytes * AUTO_BUDGET_CAPACITY_RATIO), AUTO_BUDGET_MIN_BYTES, AUTO_BUDGET_MAX_BYTES);
}

/**
 * `statfs` needs an existing path. An artifact directory is created on the first
 * write into it, so a new media-file directory has no volume of its own yet;
 * measure the nearest ancestor that exists instead of falling back to the
 * auto-budget ceiling.
 */
async function existingAncestorFor(path: string): Promise<string> {
	const start = resolve(path);
	const memoized = ancestorCache.get(start);
	if (memoized !== null) return memoized;

	let current = start;
	let stats = await getFileStats(current);
	while (!stats) {
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
		stats = await getFileStats(current);
	}
	// A directory created after this probe (the write itself) sits on the volume
	// of the ancestor it was resolved to; a new mount below waits one TTL at
	// most, exactly like the statfs cached under the old root.
	ancestorCache.set(start, current);

	return current;
}

async function readVolume(
	root: string,
	readStatfs: VolumeStatfsReader = defaultVolumeStatfsReader,
	timeoutMs: number = VOLUME_STATFS_TIMEOUT_MS,
): Promise<ArtifactsVolume> {
	const volumeRoot = await existingAncestorFor(root);
	return await volumeCache.getOrSet(volumeRoot, async () => {
		// Bounded here as well as in the default reader, so an injected reader that
		// never settles cannot wedge the write gate (mirrors `getDiskInfo`).
		const stats = await withTimeout(readStatfs(volumeRoot), timeoutMs, `statfs ${volumeRoot}`);

		return { totalBytes: stats.blocks * stats.bsize, freeBytes: stats.bavail * stats.bsize };
	});
}

async function readArtifactsVolume(
	readStatfs: VolumeStatfsReader = defaultVolumeStatfsReader,
	timeoutMs: number = VOLUME_STATFS_TIMEOUT_MS,
): Promise<ArtifactsVolume> {
	return await readVolume(serverConfig.paths.artifacts, readStatfs, timeoutMs);
}

/** The volume root of a stored artifact — sidecar previews live on a library disk. */
export function artifactVolumeRoot(storagePath: string): string {
	return resolve(dirname(storagePath));
}

/**
 * Reads the volume that holds a stored artifact; a directory path is accepted
 * too, including one the first write has not created yet.
 */
export async function readArtifactsVolumeForPath(
	storagePath: string,
	readStatfs: VolumeStatfsReader = defaultVolumeStatfsReader,
	timeoutMs: number = VOLUME_STATFS_TIMEOUT_MS,
): Promise<ArtifactsVolume> {
	return await readVolume(artifactVolumeRoot(storagePath), readStatfs, timeoutMs);
}

/** Configured `system.artifacts.coreMaxStorageGb` in bytes, or the volume-derived auto budget when 0. */
export async function resolveCoreArtifactsBudgetBytes(
	storagePath?: string,
	readStatfs: VolumeStatfsReader = defaultVolumeStatfsReader,
	timeoutMs: number = VOLUME_STATFS_TIMEOUT_MS,
): Promise<number> {
	const configuredGb = serverConfig.artifacts.coreMaxStorageGb;
	if (configuredGb > 0) return configuredGb * GIBIBYTE;

	try {
		let volume: ArtifactsVolume;
		if (storagePath) {
			volume = await readArtifactsVolumeForPath(storagePath, readStatfs, timeoutMs);
		} else {
			volume = await readArtifactsVolume(readStatfs, timeoutMs);
		}
		return computeAutoBudgetBytes(volume.totalBytes);
	} catch {
		// Volume unreadable — fall back to the auto ceiling instead of blocking generation.
		return AUTO_BUDGET_MAX_BYTES;
	}
}

/**
 * Core generators' write gate: rejects the write when it would exceed the core
 * artifacts budget or leave the artifacts volume below the free-space floor.
 */
export async function assertCoreArtifactsBudget(
	bytesAfterWrite: number,
	incomingBytes: number,
	readVolumeForGate: () => Promise<ArtifactsVolume> = readArtifactsVolume,
	reclaimableBytes = 0,
	storagePath?: string,
): Promise<void> {
	// A regeneration replaces the previous artifacts only after the new set is
	// complete. Their bytes are still on disk during the write, but they are
	// guaranteed to be deleted once the write succeeds, so the budget and the
	// free-space floor must treat them as already reclaimed.
	const effectiveBytes = Math.max(0, bytesAfterWrite - Math.max(0, reclaimableBytes));
	const budgetBytes = await resolveCoreArtifactsBudgetBytes(storagePath);
	if (effectiveBytes > budgetBytes) {
		throw budgetError(`Core artifact storage budget exceeded (${effectiveBytes}/${budgetBytes} bytes)`, {
			bytesAfterWrite: effectiveBytes,
			budgetBytes,
		});
	}

	const volume = await readVolumeForGate().catch(() => null);
	if (volume && volume.freeBytes + Math.max(0, reclaimableBytes) - incomingBytes < MIN_FREE_BYTES) {
		throw budgetError("Core artifact write rejected: artifacts volume is low on free space", {
			freeBytes: volume.freeBytes,
			minimumFreeBytes: MIN_FREE_BYTES,
		});
	}
}
