import { SystemSettingsCreator } from "@/config/system-settings.utils";

const creator = SystemSettingsCreator("system");

/**
 * How often Discover recommendation snapshots are refreshed in the background.
 * 0 disables scheduled refreshes; a stale snapshot is then served without an
 * enqueue. The bound keeps a mistyped value from hammering a weak host.
 */
export const DISCOVER_SETTINGS_DEFINITIONS = {
	"discover.recommendationRefreshHours": creator.number("discover.recommendationRefreshHours", 0, 168, 12),
} as const;
