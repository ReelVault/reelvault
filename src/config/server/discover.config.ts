import { systemSettingsStore } from "@/config/system-settings.store";

/** Live runtime settings for the background Discover recommendation refresh. */
export const discoverConfig = {
	get recommendationRefreshHours(): number {
		return systemSettingsStore.get("discover.recommendationRefreshHours");
	},
};
