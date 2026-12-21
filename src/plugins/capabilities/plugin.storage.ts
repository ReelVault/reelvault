import { PLUGIN_MAX_STORAGE_KEYS } from "@reelvault/sdk/common";

import { pluginStorageData } from "@/services/plugins/plugin-data.service";
import {
	assertPluginStorageQuota,
	invalidatePluginStorageBytes,
	updatePluginStorageBytes,
	withPluginStorageQuota,
} from "@/services/plugins/plugin-storage-quota.service";
import { KeyedMutex } from "@/utils/async/concurrency.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

import { assertStorageKey, serializeStorageValue } from "./plugin.storage.validator";

function utf8ByteLength(value: string): number {
	return Buffer.byteLength(value, "utf8");
}

/** The SDK key cap is enforced on a new key, not on overwriting, updating or deleting an existing one. */
function assertCanAddStorageKey(keyCount: number): void {
	if (keyCount < PLUGIN_MAX_STORAGE_KEYS) return;

	throw new DomainError("validation", `Plugin storage must not exceed ${PLUGIN_MAX_STORAGE_KEYS} keys`, {
		code: "plugin.storage_quota_exceeded",
		params: { maxKeys: PLUGIN_MAX_STORAGE_KEYS },
	});
}

class PluginStorageService {
	readonly serviceName = "PluginStorageService";
	readonly logger = createLogger("PluginStorageService");

	/**
	 * Serializes every write per (plugin, key): update's read-modify-write as
	 * well as set/delete racing it, so concurrent writes cannot lose writes
	 * or resurrect a deleted key.
	 */
	private readonly updateMutex = new KeyedMutex();

	async get(pluginId: string, key: string): Promise<unknown> {
		assertStorageKey(key);
		const value = await pluginStorageData.findValue(pluginId, key);
		if (value === undefined) return undefined;

		return this.parseStoredValue(pluginId, key, value);
	}

	async set(pluginId: string, key: string, value: unknown, maxBytes?: number): Promise<void> {
		assertStorageKey(key);
		const serialized = serializeStorageValue(value);

		await this.updateMutex.runExclusive(`${pluginId}:${key}`, async () => {
			await this.persistSerialized({ pluginId, key, serialized, maxBytes, currentValue: undefined });
		});
	}

	async update(pluginId: string, key: string, updater: (current: unknown) => unknown, maxBytes?: number): Promise<unknown> {
		assertStorageKey(key);

		return await this.updateMutex.runExclusive(`${pluginId}:${key}`, async () => {
			// The one current-value read serves both the updater and the quota
			// check's replacing bytes.
			const currentValue = await pluginStorageData.findValue(pluginId, key);
			let current: unknown;
			if (currentValue === undefined) {
				current = undefined;
			} else {
				current = this.parseStoredValue(pluginId, key, currentValue);
			}
			const next = await updater(current);
			const serialized = serializeStorageValue(next);
			await this.persistSerialized({ pluginId, key, serialized, maxBytes, currentValue });

			return next;
		});
	}

	async delete(pluginId: string, key: string): Promise<void> {
		assertStorageKey(key);

		await this.updateMutex.runExclusive(`${pluginId}:${key}`, async () => {
			await withPluginStorageQuota(pluginId, async () => {
				await pluginStorageData.delete(pluginId, key);
				invalidatePluginStorageBytes(pluginId);
			});
		});
	}

	/** Keys of this plugin, optionally filtered by prefix (no values — cheap enumeration). */
	async list(pluginId: string, prefix?: string): Promise<string[]> {
		// The prefix filter and the cap belong in the query: a plugin with a large
		// store used to materialize every key to hand back the first page of them.
		const keys = await pluginStorageData.findKeysByPlugin(pluginId, { prefix, limit: PLUGIN_MAX_STORAGE_KEYS });

		return keys;
	}

	async removeForPlugin(pluginId: string): Promise<void> {
		await withPluginStorageQuota(pluginId, async () => {
			await pluginStorageData.deleteForPlugin(pluginId);
			invalidatePluginStorageBytes(pluginId);
		});
	}

	private parseStoredValue(pluginId: string, key: string, value: string): unknown {
		try {
			const parsed: unknown = JSON.parse(value);

			return parsed;
		} catch (error) {
			// Keep the stored bytes untouched: silently treating this as missing
			// would let the next write overwrite recoverable data.
			this.logger.error("Plugin storage value is not valid JSON", { pluginId, key });
			throw new DomainError("internal", `Plugin storage value is corrupt: ${pluginId}/${key}`, {
				cause: error,
				code: "plugin.storage_corrupt",
			});
		}
	}

	/**
	 * Writes one serialized value under the per-plugin lock. A quota-checked write
	 * reads the current value (and the key count when it is missing) in one
	 * statement when the caller has no value in hand, checks the cached byte
	 * total, upserts, then replaces the cached total with the written one. An
	 * unchecked write upserts and invalidates, so the next checked write
	 * recomputes from the database.
	 */
	private async persistSerialized(input: {
		pluginId: string;
		key: string;
		serialized: string;
		maxBytes: number | undefined;
		currentValue: string | undefined;
	}): Promise<void> {
		await withPluginStorageQuota(input.pluginId, async () => {
			let currentValue = input.currentValue;
			if (currentValue === undefined) {
				// One statement reads the value and, only when the key is missing, the key count the cap needs.
				const stored = await pluginStorageData.findValueWithKeyCount(input.pluginId, input.key);
				currentValue = stored.value;
				if (currentValue === undefined) assertCanAddStorageKey(stored.keyCount);
			}

			if (input.maxBytes === undefined) {
				await pluginStorageData.set(input.pluginId, input.key, input.serialized);
				invalidatePluginStorageBytes(input.pluginId);

				return;
			}

			const replacingBytes = currentValue === undefined ? 0 : utf8ByteLength(currentValue);
			const newBytes = utf8ByteLength(input.serialized);
			// awaits: sequential — the quota verdict must pass before the upsert; the cached total is replaced only after it commits
			const checked = await assertPluginStorageQuota({
				pluginId: input.pluginId,
				maxBytes: input.maxBytes,
				additionalBytes: newBytes,
				replacingBytes,
			});
			await pluginStorageData.set(input.pluginId, input.key, input.serialized);
			updatePluginStorageBytes(input.pluginId, checked, {
				totalBytes: checked.totalBytes - replacingBytes + newBytes,
				blobEarliestExpiryMs: checked.blobEarliestExpiryMs,
			});
		});
	}
}

export const pluginStorageService = new PluginStorageService();
