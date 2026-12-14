import { defineSettings, SystemSettingsCreator } from "@/config/system-settings.utils";

const creator = SystemSettingsCreator("playback_defaults");

export const PLAYBACK_SETTINGS_DEFINITIONS = defineSettings(
	/**
	 * Allows `POST /v1/playback-sessions/:id/switch` to reload HLS from the
	 * current position with a new decision. Read on every request: disabling
	 * takes effect immediately (code `stream.live_switch_disabled`) without a
	 * restart and never touches sessions that are already running.
	 */
	creator.boolean("playback.liveSwitchEnabled", true),

	// Fraction of the duration after which a title counts as watched.
	creator.number("playback.completionThreshold", 0.5, 1, 0.9, { onChange: { class: "cache", invalidate: ["responseBodies"] } }),
	// Wall-clock windows and jump tolerances applied to client heartbeats. These
	// bound how much progress a crash can lose and what counts as a seek.
	creator.number("playback.progressPersistWindowMs", 5_000, 600_000, 30_000, { unit: "ms" }),
	creator.number("playback.positionDiscontinuitySeconds", 5, 600, 30, { unit: "s" }),
	creator.number("playback.backwardPositionToleranceSeconds", 0, 30, 1, { unit: "s" }),
);
