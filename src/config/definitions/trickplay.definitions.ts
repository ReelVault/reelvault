import { defineSettings, SystemSettingsCreator } from "@/config/system-settings.utils";

const creator = SystemSettingsCreator("trickplay");

export const TRICKPLAY_STORAGE_MODES = ["global", "sidecar"] as const;
export type TrickplayStorageMode = (typeof TRICKPLAY_STORAGE_MODES)[number];

export const TRICKPLAY_SETTINGS_DEFINITIONS = defineSettings(
	creator.boolean("trickplay.enabled", true),
	creator.boolean("trickplay.autoOnRefresh", true),
	// Default for libraries without an explicit per-library override.
	creator.enum("trickplay.storageMode", [...TRICKPLAY_STORAGE_MODES], "global"),
	creator.number("trickplay.intervalSeconds", 2, 60, 10),
	creator.number("trickplay.tileWidth", 160, 640, 320),
	creator.number("trickplay.columns", 2, 10, 5),
	// Upper bound on extracted frames per file (duration ÷ interval is clamped to it).
	creator.number("trickplay.maxFramesPerFile", 300, 5000, 1200),
	// Resource guards: defaults match the values used before these were settings.
	creator.number("trickplay.pauseMemoryPercent", 50, 99, 90),
	creator.number("trickplay.jobCooldownMs", 0, 60_000, 5_000),
	creator.number("trickplay.frameTimeoutMs", 5_000, 300_000, 30_000),
	creator.number("trickplay.tileTimeoutMs", 30_000, 900_000, 300_000),
	creator.number("trickplay.gridConcurrencyMultiplier", 0.25, 4, 1),
	creator.number("trickplay.frameConcurrencyMultiplier", 0.25, 4, 1),

	// 0 = automatic: 5% of the artifacts volume capacity clamped to 5–100 GB.
	// Caps every core-generated artifact (trickplay sprites and VTT today) —
	// plugins keep their own fixed quota in server.constants.
	creator.number("system.artifacts.coreMaxStorageGb", 0, 100_000, 0),
);
