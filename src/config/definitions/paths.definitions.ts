import { join } from "node:path";
import { env } from "@/config/env.config";
import { defineSettings, SystemSettingsCreator } from "@/config/system-settings.utils";

const creator = SystemSettingsCreator("system");

export const PATHS_SETTINGS_DEFINITIONS = defineSettings(
	creator.string("paths.transcodes", join(env.ROOT_DIR, "transcodes")),
	creator.string("paths.downloads", join(env.ROOT_DIR, "downloads")),
	creator.string("paths.backups", join(env.ROOT_DIR, "backups")),
	creator.string("paths.cache", join(env.ROOT_DIR, "cache")),
);
