import { defineSettings, SystemSettingsCreator } from "@/config/system-settings.utils";

const creator = SystemSettingsCreator("downloads");

/**
 * Storage quota per profile in bytes; 0 disables the quota.
 * Retention 0 = keep finished downloads forever. It never spares artifacts no
 * download row references: the orphan sweep removes those regardless, because
 * nothing serves them — only referenced downloads live as long as retention says.
 */
export const DOWNLOADS_SETTINGS_DEFINITIONS = defineSettings(
	creator.boolean("downloads.enabled", true),
	creator.number("downloads.maxStorageBytesPerProfile", 0, Number.MAX_SAFE_INTEGER, 21_474_836_480),
	creator.number("downloads.retentionDays", 0, 365, 0),
	// Delete a completed download N days after its media file was fully watched; 0 disables the sweep.
	creator.number("downloads.autoDeleteWatchedDays", 0, 365, 0),
	// Simultaneously processing downloads per profile — ffmpeg is CPU-heavy, raise on capable hosts.
	creator.number("downloads.maxConcurrentPerProfile", 1, 5, 1),
);
