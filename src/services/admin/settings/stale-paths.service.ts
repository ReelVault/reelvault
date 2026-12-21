import { isAbsolute } from "node:path";

import { SYSTEM_SETTINGS } from "@/config/system-settings.definitions";
import { systemSettingsRepository } from "@/repositories/admin/system-settings.repository";
import { fsErrorCode } from "@/utils/errors/domain.errors";
import { statWithTimeout } from "@/utils/filesystem/file.utils";

export const PATH_SETTING_KEYS = ["paths.transcodes", "paths.downloads", "paths.backups", "paths.cache"] as const;
export type PathSettingKey = (typeof PATH_SETTING_KEYS)[number];

/** A stored absolute path override that no longer points at a directory after the installation moved. */
export interface StalePathWarning {
	readonly key: PathSettingKey;
	readonly value: string;
	/** The current default under this installation's data directory. */
	readonly defaultPath: string;
}

interface SettingRowLike {
	readonly key: string;
	readonly value: string;
}

async function pathIsMissing(path: string): Promise<boolean> {
	try {
		await statWithTimeout(path);

		return false;
	} catch (error) {
		const code = fsErrorCode(error);

		return code === "ENOENT" || code === "ENOTDIR";
	}
}

/**
 * Detects stored absolute `paths.*` overrides whose target vanished, which is what an installation move leaves behind.
 * The settings are never rewritten here: doctor and the admin status report the key and both paths so the operator
 * can update or reset it knowingly.
 */
export async function detectStalePathSettings(rows?: readonly SettingRowLike[]): Promise<StalePathWarning[]> {
	const stored = rows ?? (await systemSettingsRepository.list());
	const warnings: StalePathWarning[] = [];
	for (const key of PATH_SETTING_KEYS) {
		const row = stored.find((entry) => entry.key === key);
		if (!row) continue;

		const value = row.value.trim();
		const defaultPath = SYSTEM_SETTINGS[key].default;
		if (typeof defaultPath !== "string" || !isAbsolute(value) || value === defaultPath) continue;
		if (!(await pathIsMissing(value))) continue;

		warnings.push({ key, value, defaultPath });
	}

	return warnings;
}
