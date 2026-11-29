import { defineSettings, SystemSettingsCreator } from "@/config/system-settings.utils";

const creator = SystemSettingsCreator("playback_defaults");

export const PLAYBACK_SETTINGS_DEFINITIONS = defineSettings(
	/**
	 * Allows `POST /v1/playback-sessions/:id/switch` to reload HLS from the
	 * current position with a new decision. Read on every request: disabling
	 * takes effect immediately (code `stream.live_switch_disabled`) without a
	 * restart and never touches sessions that are already running.
	 */
	creator.boolean("playback.liveSwitchEnabled", true, { restartRequired: false }),
);
