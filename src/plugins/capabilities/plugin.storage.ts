import { pluginStorageData } from "@/services/plugins/plugin-data.service";
import { assertPluginStorageQuota, withPluginStorageQuota } from "@/services/plugins/plugin-storage-quota.service";
import { KeyedMutex } from "@/utils/concurrency.utils";
import { DomainError } from "@/utils/domain.errors";
import { createLogger } from "@/utils/logger.utils";
import { assertStorageKey, serializeStorageValue } from "./plugin.storage.validator";

/** Hard cap on keys returned by `list` so a plugin cannot pull an unbounded result set into memory. */
const MAX_STORAGE_KEYS = 10_000;

class PluginStorageService {
	readonly serviceName = "PluginStorageService";
	readonly logger = createLogger("PluginStorageService");

	/** Serializes read-modify-write per (plugin, key) so concurrent updates cannot lose writes. */
	private readonly updateMutex = new KeyedMutex();

	async get(pluginId: string, key: string): Promise<unknown> {
		assertStorageKey(key);
		const value = await pluginStorageData.findValue(pluginId, key);
		if (value === undefined) return undefined;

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

	async set(pluginId: string, key: string, value: unknown, maxBytes?: number): Promise<void> {
		assertStorageKey(key);
		const serialized = serializeStorageValue(value);
		const serializedBytes = new TextEncoder().encode(serialized).length;

		await withPluginStorageQuota(pluginId, maxBytes, async () => {
			if (maxBytes !== undefined) {
				const current = await pluginStorageData.findValue(pluginId, key);
				await assertPluginStorageQuota({
					pluginId,
					maxBytes,
					additionalBytes: serializedBytes,
					replacingBytes: current === undefined ? 0 : new TextEncoder().encode(current).length,
				});
			}
			await pluginStorageData.set(pluginId, key, serialized);
		});
	}

	async update(pluginId: string, key: string, updater: (current: unknown) => unknown, maxBytes?: number): Promise<unknown> {
		assertStorageKey(key);

		return await this.updateMutex.runExclusive(`${pluginId}:${key}`, async () => {
			const current = await this.get(pluginId, key);
			const next = await updater(current);
			await this.set(pluginId, key, next, maxBytes);

			return next;
		});
	}

	async delete(pluginId: string, key: string): Promise<void> {
		assertStorageKey(key);
		await pluginStorageData.delete(pluginId, key);
	}

	/** Keys of this plugin, optionally filtered by prefix (no values — cheap enumeration). */
	async list(pluginId: string, prefix?: string): Promise<string[]> {
		// The prefix filter and the cap belong in the query: a plugin with a large
		// store used to materialize every key to hand back the first page of them.
		const keys = await pluginStorageData.findKeysByPlugin(pluginId, { prefix, limit: MAX_STORAGE_KEYS });

		return keys;
	}

	async removeForPlugin(pluginId: string): Promise<void> {
		await pluginStorageData.deleteForPlugin(pluginId);
	}
}

export const pluginStorageService = new PluginStorageService();
