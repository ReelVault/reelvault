import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { pluginBlobData, pluginStorageData } from "@/services/plugins/plugin-data.service";
import { KeyedMutex } from "@/utils/concurrency.utils";
import { DomainError } from "@/utils/domain.errors";

/**
 * Serializes quota-checked writes per plugin. Key-value entries and blobs share
 * one `storageBytes` allowance, so the two stores must not race past it.
 */
const quotaMutex = new KeyedMutex();

export async function withPluginStorageQuota<T>(pluginId: string, maxBytes: number | undefined, run: () => Promise<T>): Promise<T> {
	if (maxBytes === undefined) return await run();

	return await quotaMutex.runExclusive(pluginId, run);
}

/** Refuses a write when the plugin's key-value entries and blobs would exceed `maxBytes`. */
export async function assertPluginStorageQuota(input: {
	pluginId: string;
	maxBytes: number;
	additionalBytes: number;
	replacingBytes?: number | undefined;
	tx?: DatabaseTransaction | undefined;
}): Promise<void> {
	const storageBytes = await pluginStorageData.sumValueBytesByPlugin(input.pluginId, input.tx);
	const blobBytes = await pluginBlobData.sumSizeByPlugin(input.pluginId, input.tx);
	const total = storageBytes + blobBytes - (input.replacingBytes ?? 0) + input.additionalBytes;
	if (total <= input.maxBytes) return;

	throw new DomainError("validation", `Plugin storage must not exceed ${input.maxBytes} bytes`, {
		code: "plugin.storage_quota_exceeded",
		params: { maxBytes: input.maxBytes },
	});
}
