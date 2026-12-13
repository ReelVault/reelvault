import { join } from "node:path";
import type { PluginBlob, PluginBlobMetadata, PluginBlobWriteOptions } from "@reelvault/sdk/plugin";
import { file } from "bun";
import { serverConfig } from "@/config/server/server.config";
import { contentByteSize, createDirectoryOnce, writeFileWithRollback } from "@/plugins/shared/plugin.file-record.utils";
import { type DatabaseTransaction, type PluginBlobRow, pluginBlobData } from "@/services/plugins/plugin-data.service";
import {
	assertPluginStorageQuota,
	invalidatePluginStorageBytes,
	type PluginStorageByteEntry,
	updatePluginStorageBytes,
	withPluginStorageQuota,
} from "@/services/plugins/plugin-storage-quota.service";
import { KeyedMutex } from "@/utils/async/concurrency.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { deleteFile } from "@/utils/filesystem/file.utils";
import { isExpired } from "@/utils/time/time.utils";
import { assertPluginBlobWrite } from "./plugin.blobs.validator";
import { assertStorageKey } from "./plugin.storage.validator";

class PluginBlobsService {
	private readonly operationQueue = new KeyedMutex();
	/** Creates the blob storage directory once per process instead of on every put(). */
	private readonly ensureStorageDirectory = createDirectoryOnce(
		serverConfig.paths.pluginBlobs,
		() =>
			new DomainError("validation", `Failed to create plugin blob storage directory: ${serverConfig.paths.pluginBlobs}`, {
				code: "plugin.blobs_storage_failed",
			}),
	);

	async put(
		pluginId: string,
		key: string,
		content: Blob | Uint8Array,
		options: PluginBlobWriteOptions,
		maxBytes?: number,
	): Promise<PluginBlobMetadata> {
		assertStorageKey(key);
		assertPluginBlobWrite(content, options);

		return await this.operationQueue.runExclusive(pluginId, async () => {
			return await withPluginStorageQuota(pluginId, async () => {
				// Both locks serialize this plugin, so the entry read here is still current in the transaction below.
				const current = await this.removeExpiredForPluginKey(pluginId, key);
				const size = contentByteSize(content);

				const storageKey = crypto.randomUUID();
				const now = new Date();
				const expiresAt = new Date(now.getTime() + options.expiresInMs);
				await this.ensureStorageDirectory();

				let quotaChecked: PluginStorageByteEntry | undefined;
				// The file is copied before the transaction, so the database write lock is not held for the copy.
				// A rejected row (quota) removes the file again through writeFileWithRollback.
				await writeFileWithRollback(this.storagePath(storageKey), content, () =>
					pluginBlobData.transaction(async (tx) => {
						quotaChecked = await this.assertWithinPluginQuota(pluginId, size, current, tx, maxBytes);
						await pluginBlobData.set(
							{
								pluginId,
								key,
								storageKey,
								contentType: options.contentType,
								size,
								expiresAt,
								createdAt: now,
								updatedAt: now,
							},
							tx,
						);
					}),
				);

				// The transaction committed (a rejected write never reaches here, so the
				// cached total is untouched by rollbacks): replace it with the written
				// total, or drop it for an unchecked write.
				if (quotaChecked === undefined) {
					invalidatePluginStorageBytes(pluginId);
				} else {
					let blobEarliestExpiryMs = expiresAt.getTime();
					if (quotaChecked.blobEarliestExpiryMs !== null) {
						blobEarliestExpiryMs = Math.min(blobEarliestExpiryMs, quotaChecked.blobEarliestExpiryMs);
					}
					updatePluginStorageBytes(pluginId, quotaChecked, {
						totalBytes: quotaChecked.totalBytes - (current?.size ?? 0) + size,
						blobEarliestExpiryMs,
					});
				}

				if (current) await deleteFile(this.storagePath(current.storageKey));

				return { key, contentType: options.contentType, size, createdAt: now.toISOString(), expiresAt: expiresAt.toISOString() };
			});
		});
	}

	async get(pluginId: string, key: string): Promise<PluginBlob | undefined> {
		assertStorageKey(key);

		const entry = await pluginBlobData.findEntry(pluginId, key);
		if (!entry) return undefined;

		// Outside the queue so a hit never waits behind a put copying a multi-MB
		// file. The returned BunFile is lazy, so a concurrent put for the same
		// key may replace and delete this file after exists() passes; that race
		// pre-existed (the locked get released the queue before the caller read
		// the file) — this widens it only by the exists() window.
		const hit = await this.readLiveBlob(entry);
		if (hit) return hit;

		// Expired or its file is gone: clean up under the same queue the
		// mutators hold, re-reading the entry because a put may have replaced
		// it while the unlocked read was missing.
		return await this.operationQueue.runExclusive(pluginId, async (): Promise<PluginBlob | undefined> => {
			const current = await pluginBlobData.findEntry(pluginId, key);
			if (!current) return undefined;

			const currentHit = await this.readLiveBlob(current);
			if (currentHit) return currentHit;

			await this.deleteEntry(current);

			return undefined;
		});
	}

	async delete(pluginId: string, key: string): Promise<void> {
		assertStorageKey(key);
		await this.operationQueue.runExclusive(pluginId, async () => {
			const entry = await pluginBlobData.findEntry(pluginId, key);
			if (entry) await this.deleteEntry(entry);
		});
	}

	async removeForPlugin(pluginId: string): Promise<void> {
		await this.operationQueue.runExclusive(pluginId, async () => {
			// Page by key so a plugin with many tiny blobs is never loaded at once.
			// Rows are deleted page-by-page (before their files), keeping the
			// delete-then-unlink ordering of the previous implementation.
			const pageSize = serverConfig.database.queryChunkSize;
			let afterKey: string | undefined;
			for (;;) {
				const page = await pluginBlobData.findByPlugin(pluginId, { afterKey, limit: pageSize });
				if (page.length === 0) break;

				const keys = page.map((entry) => entry.key);
				// awaits: sequential — rows are deleted before their files, so no row points at a removed file
				await pluginBlobData.deleteByKeys(pluginId, keys);
				await mapConcurrent(page, serverConfig.plugins.blobs.cleanupConcurrency, (entry) => deleteFile(this.storagePath(entry.storageKey)));

				if (page.length < pageSize) break;

				afterKey = keys.at(-1);
			}
			invalidatePluginStorageBytes(pluginId);
		});
	}

	async purgeExpired(signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		const pageSize = serverConfig.database.queryChunkSize;
		// Each page's `deleteEntry` removes its rows, so repeated calls make progress.
		for (;;) {
			const entries = await pluginBlobData.findExpired(new Date(), pageSize);
			if (entries.length === 0) break;

			await mapConcurrent(
				entries,
				serverConfig.plugins.blobs.cleanupConcurrency,
				(entry) =>
					this.operationQueue.runExclusive(entry.pluginId, async () => {
						const current = await pluginBlobData.findEntry(entry.pluginId, entry.key);
						if (current?.storageKey === entry.storageKey) await this.deleteEntry(current);
					}),
				signal,
			);

			if (entries.length < pageSize) break;

			signal?.throwIfAborted();
		}
	}

	/** The blob for a live entry whose file is present; undefined when it is expired or the file is gone, so the caller cleans up under the queue. */
	private async readLiveBlob(entry: PluginBlobRow): Promise<PluginBlob | undefined> {
		if (isExpired(entry.expiresAt)) return undefined;

		const content = file(this.storagePath(entry.storageKey));
		if (!(await content.exists())) return undefined;

		return { ...this.toMetadata(entry), content };
	}

	private async assertWithinPluginQuota(
		pluginId: string,
		newEntrySize: number,
		replacing: PluginBlobRow | undefined,
		tx: DatabaseTransaction,
		maxBytes: number | undefined,
	): Promise<PluginStorageByteEntry | undefined> {
		const totalSize = (await pluginBlobData.sumSizeByPlugin(pluginId, tx)) - (replacing?.size ?? 0) + newEntrySize;
		if (totalSize > serverConfig.plugins.blobs.maxStorageBytes) {
			throw new DomainError("validation", `Plugin blob storage must not exceed ${serverConfig.plugins.blobs.maxStorageBytes} bytes`, {
				code: "plugin.blobs_quota_exceeded",
				params: { maxBytes: serverConfig.plugins.blobs.maxStorageBytes },
			});
		}
		if (maxBytes === undefined) return undefined;

		return await assertPluginStorageQuota({
			pluginId,
			maxBytes,
			additionalBytes: newEntrySize,
			replacingBytes: replacing?.size ?? 0,
			tx,
		});
	}

	private async removeExpiredForPluginKey(pluginId: string, key: string): Promise<PluginBlobRow | undefined> {
		const entry = await pluginBlobData.findEntry(pluginId, key);
		if (entry && isExpired(entry.expiresAt)) {
			await this.deleteEntry(entry);
			return undefined;
		}
		return entry;
	}

	private async deleteEntry(entry: PluginBlobRow): Promise<void> {
		// awaits: sequential — rows are deleted before their files, so no row points at a removed file
		await pluginBlobData.delete(entry.pluginId, entry.key);
		await deleteFile(this.storagePath(entry.storageKey));
		// The row is gone: the cached byte total (if any) still counts it.
		invalidatePluginStorageBytes(entry.pluginId);
	}

	private toMetadata(entry: PluginBlobRow): PluginBlobMetadata {
		return {
			key: entry.key,
			contentType: entry.contentType,
			size: entry.size,
			createdAt: entry.createdAt.toISOString(),
			expiresAt: entry.expiresAt.toISOString(),
		};
	}

	private storagePath(storageKey: string): string {
		return join(serverConfig.paths.pluginBlobs, storageKey);
	}
}

export const pluginBlobsService = new PluginBlobsService();
