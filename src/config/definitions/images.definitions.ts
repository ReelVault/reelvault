import { DAY } from "@/config/server/server.constants";
import { defineSettings, SystemSettingsCreator } from "@/config/system-settings.utils";
import { MIB } from "@/utils/bytes/bytes.utils";

const creator = SystemSettingsCreator("images");

/**
 * How long an orphaned file named in a valid manifest is kept so adoption can
 * find it after a database reset. Becomes an `images.*` setting once the sweep
 * needs a configurable window.
 */
export const IMAGE_MANIFEST_GRACE_MS = DAY;

export const IMAGES_SETTINGS_DEFINITIONS = defineSettings(
	creator.number("images.defaultQuality", 10, 100, 85),
	creator.number("images.defaultWidth", 100, 3840, 828),
	creator.number("images.maxWidth", 500, 7680, 1920),
	creator.number("images.maxHeight", 500, 7680, 1920),
	creator.number("images.maxUploadBytes", MIB, Number.MAX_SAFE_INTEGER, 20 * MIB),
);
