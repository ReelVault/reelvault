import { join } from "node:path";
import type { ErrorCode } from "@reelvault/sdk/common";
import { PLUGIN_ID_PATTERN } from "@reelvault/sdk/plugin";
import { env } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";
import { KeyedMutex } from "@/utils/async/concurrency.utils";
import { KIB } from "@/utils/bytes/bytes.utils";
import { decryptSecret, encryptSecret } from "@/utils/crypto/secret-crypto.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { fileExists, readJsonFile, writeFileAtomic } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { isRecord } from "@/utils/types/type.utils";

const CONFIG_FILENAME = "config.json";
const MAX_CONFIG_BYTES = 512 * KIB;
export const PLUGIN_CONFIG_UNREADABLE = "plugin.config_unreadable";
/** Config holds API keys/tokens — owner-only, never world-readable. */
const CONFIG_FILE_MODE = 0o600;

/** A sealed config value: an object wrapper, so a plaintext string can never be mistaken for ciphertext. */
const ENCRYPTED_VALUE_KEY = "$encrypted";

interface EncryptedConfigValue {
	[ENCRYPTED_VALUE_KEY]: string;
}

function isEncryptedConfigValue(value: unknown): value is EncryptedConfigValue {
	return isRecord(value) && Object.keys(value).length === 1 && typeof value[ENCRYPTED_VALUE_KEY] === "string";
}

export class PluginConfig {
	readonly logger = createLogger("PluginConfig");
	private readonly pluginsDirectory: string;
	/** Key for sealed config values; the same master secret every other sealed setting uses. */
	private readonly masterSecret: string;
	/** Serialises read-merge-write per plugin so concurrent saves cannot drop fields. */
	private readonly saveMutex = new KeyedMutex();

	constructor(pluginsDirectory = serverConfig.paths.plugins, masterSecret = env.BETTER_AUTH_SECRET) {
		this.pluginsDirectory = pluginsDirectory;
		this.masterSecret = masterSecret;
	}

	/** Fully resolved config for a plugin directory, used at runtime. */
	async load(pluginDir: string): Promise<Record<string, unknown>> {
		const { values, cause } = await this.read(pluginDir);
		if (cause !== undefined) {
			// A config.json that exists but is unreadable would otherwise silently reset the plugin to its defaults.
			this.logger.warn(`Plugin config could not be read — using defaults: ${join(pluginDir, CONFIG_FILENAME)}`, { error: cause });
		}

		return values;
	}

	/** Stable code when `config.json` exists but is unreadable; undefined when it is absent or valid. */
	async readError(pluginDir: string): Promise<ErrorCode | undefined> {
		return (await this.read(pluginDir)).code;
	}

	private async read(pluginDir: string): Promise<{ values: Record<string, unknown>; code?: ErrorCode; cause?: unknown }> {
		const configPath = join(pluginDir, CONFIG_FILENAME);
		try {
			if (!(await fileExists(configPath))) return { values: {} };

			const config = await readJsonFile<unknown>(configPath, { silent: true, maxSize: MAX_CONFIG_BYTES });
			if (isRecord(config)) return { values: this.openSecrets(config) };

			return { values: {}, code: PLUGIN_CONFIG_UNREADABLE, cause: "not a JSON object" };
		} catch (error) {
			return { values: {}, code: PLUGIN_CONFIG_UNREADABLE, cause: error };
		}
	}

	/** Opens sealed values; a plaintext value from an earlier version passes through unchanged. */
	private openSecrets(config: Record<string, unknown>): Record<string, unknown> {
		const values: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(config)) {
			values[key] = isEncryptedConfigValue(value) ? decryptSecret(value[ENCRYPTED_VALUE_KEY], this.masterSecret) : value;
		}

		return values;
	}

	/** Seals the declared secret fields; every other value stays readable on disk. */
	private sealSecrets(config: Record<string, unknown>, secretKeys: ReadonlySet<string>): Record<string, unknown> {
		const sealed: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(config)) {
			sealed[key] =
				secretKeys.has(key) && typeof value === "string" ? { [ENCRYPTED_VALUE_KEY]: encryptSecret(value, this.masterSecret) } : value;
		}

		return sealed;
	}

	/** Merges `updatedConfig` into the stored config; keys listed in `remove` are dropped first (a reset to the defaults).
	 * `secretKeys` names the fields to seal at rest - the same set the admin API redacts. */
	async save(
		pluginName: string,
		updatedConfig: Record<string, unknown>,
		pruneTo?: ReadonlySet<string>,
		remove: readonly string[] = [],
		secretKeys: ReadonlySet<string> = new Set(),
	): Promise<Record<string, unknown>> {
		const pluginDir = this.resolvePluginDirectory(pluginName);

		return await this.saveMutex.runExclusive(pluginName, async () => {
			const existingRaw = await this.load(pluginDir);
			const mergedConfig: Record<string, unknown> = { ...existingRaw };
			for (const key of remove) {
				Reflect.deleteProperty(mergedConfig, key);
			}

			for (const [key, value] of Object.entries(updatedConfig)) {
				mergedConfig[key] = value;
			}

			const persistedConfig = pruneTo ? pruneKeys(mergedConfig, pruneTo) : mergedConfig;

			const serialized = `${JSON.stringify(this.sealSecrets(persistedConfig, secretKeys), null, 2)}\n`;
			if (serialized.length > MAX_CONFIG_BYTES) {
				throw new DomainError("validation", `Plugin configuration exceeds the ${MAX_CONFIG_BYTES} byte limit`, {
					code: "plugin.config_too_large",
					params: { maxBytes: MAX_CONFIG_BYTES },
				});
			}

			// Atomic write: a crash mid-write must not corrupt the existing config.
			const configPath = join(pluginDir, CONFIG_FILENAME);
			await writeFileAtomic(configPath, serialized, { chmod: CONFIG_FILE_MODE, durable: true });

			return persistedConfig;
		});
	}

	resolvePluginDirectory(pluginName: string): string {
		if (!PLUGIN_ID_PATTERN.test(pluginName)) {
			throw new DomainError("validation", "Plugin configuration requested with an invalid directory name", {
				code: "plugin.config_directory_invalid",
			});
		}

		return join(this.pluginsDirectory, pluginName);
	}
}

function pruneKeys(config: Record<string, unknown>, allowed: ReadonlySet<string>): Record<string, unknown> {
	const pruned: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(config)) {
		if (allowed.has(key)) pruned[key] = value;
	}
	return pruned;
}
