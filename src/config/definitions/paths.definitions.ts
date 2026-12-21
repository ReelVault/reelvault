import { isAbsolute, join, parse, relative, resolve } from "node:path";

import { env } from "@/config/env.config";
import { defineSettings, type KeyedDefinition, SystemSettingsCreator } from "@/config/system-settings.utils";

const creator = SystemSettingsCreator("system");

function containsControlCharacter(value: string): boolean {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code < 0x20 || code === 0x7f) return true;
	}

	return false;
}

function isPathInsideOrEqual(candidate: string, parent: string): boolean {
	const relation = relative(parent, candidate);

	return relation === "" || !(relation.startsWith("..") || isAbsolute(relation));
}

function protectedDataPaths(): string[] {
	return [resolve(env.ROOT_DIR), join(resolve(env.ROOT_DIR), env.DB_FILE_NAME), resolve(process.cwd())];
}

/**
 * Whether a configurable server directory is safe to create, write and clean:
 * an absolute, control-character-free path that is neither a filesystem root
 * nor an ancestor (or the same path) of the data directory, its database or
 * the installation directory. A value such as `/` would otherwise let boot
 * cleanup or downloads target the whole host.
 */
export function isSafeDataDirectoryPath(value: string): boolean {
	if (value.length === 0 || containsControlCharacter(value)) return false;
	if (!isAbsolute(value)) return false;

	const resolved = resolve(value);
	if (resolved === parse(resolved).root) return false;
	const resolvedDataPaths = protectedDataPaths();
	return !resolvedDataPaths.some((protectedPath) => isPathInsideOrEqual(protectedPath, resolved));
}

function pathSetting<K extends string>(key: K, defaultValue: string): KeyedDefinition<K, string> {
	const definition = creator.string(key, defaultValue);

	return {
		...definition,
		validate: (raw) => {
			const value = definition.validate(raw);
			if (value === null || !isSafeDataDirectoryPath(value)) return null;

			return value;
		},
	};
}

export const PATHS_SETTINGS_DEFINITIONS = defineSettings(
	pathSetting("paths.transcodes", join(env.ROOT_DIR, "transcodes")),
	pathSetting("paths.downloads", join(env.ROOT_DIR, "downloads")),
	pathSetting("paths.backups", join(env.ROOT_DIR, "backups")),
	pathSetting("paths.cache", join(env.ROOT_DIR, "cache")),
);
