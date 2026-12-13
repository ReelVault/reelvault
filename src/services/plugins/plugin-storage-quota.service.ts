import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { pluginBlobData, pluginStorageData } from "@/services/plugins/plugin-data.service";
import { KeyedMutex } from "@/utils/async/concurrency.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { DomainError } from "@/utils/errors/domain.errors";

/**
 * Serializes storage writes per plugin. Key-value entries and blobs share one
 * `storageBytes` allowance, so the two stores must not race past it — and every
 * byte-changing write takes this lock, so no writer can change the stored bytes
 * underneath a quota check that already read the cached total.
 */
const quotaMutex = new KeyedMutex();

/** Bounded per-plugin byte totals, LRU-evicted past this many plugins. */
const PLUGIN_STORAGE_BYTE_CACHE_MAX_SIZE = 64;

/**
 * Combined key-value and blob bytes of one plugin, plus the moment its earliest
 * live blob expires. Blob bytes leave the quota total when that moment passes
 * (the SUM query excludes expired blobs), so the cache entry expires with it and
 * the next check recomputes instead of serving a total the database no longer holds.
 */
export interface PluginStorageByteEntry {
	totalBytes: number;
	blobEarliestExpiryMs: number | null;
}

const pluginStorageByteTotals = new MemoryCache<PluginStorageByteEntry>({
	ttlMs: -1,
	maxSize: PLUGIN_STORAGE_BYTE_CACHE_MAX_SIZE,
	expiresAt: (entry) => entry.blobEarliestExpiryMs ?? Number.POSITIVE_INFINITY,
	name: "plugin-storage-byte-totals",
});

/** Runs `run` under the per-plugin storage lock (see `quotaMutex`). */
export async function withPluginStorageQuota<T>(pluginId: string, run: () => Promise<T>): Promise<T> {
	return await quotaMutex.runExclusive(pluginId, run);
}

async function loadPluginStorageBytes(pluginId: string, tx: DatabaseTransaction | undefined): Promise<PluginStorageByteEntry> {
	const storageBytes = await pluginStorageData.sumValueBytesByPlugin(pluginId, tx);
	const blob = await pluginBlobData.sumSizeAndEarliestExpiryByPlugin(pluginId, tx);

	return { totalBytes: storageBytes + blob.totalSize, blobEarliestExpiryMs: blob.earliestExpiry?.getTime() ?? null };
}

/**
 * The plugin's cached byte total, loaded with the two SUMs on a miss. A `tx`
 * load is stored as-is: callers check the quota before writing in their
 * transaction, so the loaded total is the committed state whether the
 * transaction later commits or rolls back.
 */
export async function getPluginStorageBytes(pluginId: string, tx?: DatabaseTransaction): Promise<PluginStorageByteEntry> {
	// Warm hit: return the cached total without a promise from getOrSet. Entries
	// are never undefined, so a peek miss falls through to getOrSet.
	const cached = pluginStorageByteTotals.peek(pluginId);
	if (cached !== undefined) return cached;

	return await pluginStorageByteTotals.getOrSet(pluginId, async () => await loadPluginStorageBytes(pluginId, tx));
}

/**
 * Replaces the cached total with the one a committed write produced, but only
 * when the entry the write was checked against is still cached. A concurrent
 * delete invalidates after its commit; resurrecting the checked entry over that
 * invalidation would serve a total the database no longer holds. The identity
 * check and the set run with no await between them, so nothing slips in between.
 */
export function updatePluginStorageBytes(pluginId: string, checked: PluginStorageByteEntry, written: PluginStorageByteEntry): void {
	if (pluginStorageByteTotals.get(pluginId) === checked) pluginStorageByteTotals.set(pluginId, written);
}

/** Drops the cached total after a committed write changed the stored bytes; the next check recomputes it. */
export function invalidatePluginStorageBytes(pluginId: string): void {
	pluginStorageByteTotals.delete(pluginId);
}

/** Drops every cached total (test-database reset: a fresh database must not see a previous test's bytes). */
export function clearPluginStorageByteTotals(): void {
	pluginStorageByteTotals.clear();
}

/**
 * Refuses a write when the plugin's key-value entries and blobs would exceed `maxBytes`.
 * Returns the entry the verdict was checked against, so the caller can replace it with
 * the written total once its write commits (see `updatePluginStorageBytes`).
 */
export async function assertPluginStorageQuota(input: {
	pluginId: string;
	maxBytes: number;
	additionalBytes: number;
	replacingBytes?: number | undefined;
	tx?: DatabaseTransaction | undefined;
}): Promise<PluginStorageByteEntry> {
	const entry = await getPluginStorageBytes(input.pluginId, input.tx);
	const total = entry.totalBytes - (input.replacingBytes ?? 0) + input.additionalBytes;
	if (total <= input.maxBytes) return entry;

	throw new DomainError("validation", `Plugin storage must not exceed ${input.maxBytes} bytes`, {
		code: "plugin.storage_quota_exceeded",
		params: { maxBytes: input.maxBytes },
	});
}
