import { defineSettings, SystemSettingsCreator } from "@/config/system-settings.utils";
import { MIB } from "@/utils/bytes.utils";

const creator = SystemSettingsCreator("images");

export const IMAGES_SETTINGS_DEFINITIONS = defineSettings(
	creator.number("images.defaultQuality", 10, 100, 60),
	creator.number("images.defaultWidth", 100, 3840, 828),
	creator.number("images.maxWidth", 500, 7680, 1920),
	creator.number("images.maxHeight", 500, 7680, 1920),
	creator.number("images.maxUploadBytes", MIB, Number.MAX_SAFE_INTEGER, 20 * MIB),
);
