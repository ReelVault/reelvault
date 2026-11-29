import { SystemSettingsCreator } from "@/config/system-settings.utils";

// The SDK fixes the admin settings group union, so catalog keys live in the
// existing `system` group (as `discover.*` does) and still render in the UI
// without a shared-package release.
const creator = SystemSettingsCreator("system");

/** Number of days a new title or a new media file for an existing title keeps its badge. 0 disables both badges. */
export const CATALOG_SETTINGS_DEFINITIONS = {
	"catalog.newContentWindowDays": creator.number("catalog.newContentWindowDays", 0, 365, 14, { unit: "days" }),
	/** Comma-separated library ids in the order every client should show by default. */
	"catalog.libraryOrder": creator.string("catalog.libraryOrder", ""),
} as const;
