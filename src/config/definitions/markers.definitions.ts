import { defineSettings, SystemSettingsCreator } from "@/config/system-settings.utils";

const creator = SystemSettingsCreator("markers");

/** Timeline segment kinds the player can auto-skip, offer or hide. */
export const SEGMENT_TYPES = ["intro", "credits", "recap", "preview", "chapter", "highlight"] as const;
export type SegmentType = (typeof SEGMENT_TYPES)[number];

export const SEGMENT_MODES = ["auto", "ask", "never"] as const;
export type SegmentMode = (typeof SEGMENT_MODES)[number];

/** Empty means unset: fall back to the profile's existing autoSkip preferences. */
const SEGMENT_MODE_SETTING_OPTIONS = ["", ...SEGMENT_MODES] as const;

function segmentModeSetting<T extends SegmentType>(type: T) {
	return creator.enum(`markers.segmentMode.${type}`, [...SEGMENT_MODE_SETTING_OPTIONS], "");
}

/**
 * Chapter-title keywords for automatic intro/credits/recap markers, matched
 * against the FIRST word of a named chapter (case- and diacritics-insensitive).
 * English defaults on purpose — the server ships no language-specific word
 * lists; extend these in the admin panel with your language's terms.
 */
export const MARKERS_SETTINGS_DEFINITIONS = defineSettings(
	creator.stringArray("markers.introKeywords", ["intro", "opening", "op"]),
	creator.stringArray("markers.creditsKeywords", ["credits", "credit", "ending", "outro"]),
	creator.stringArray("markers.recapKeywords", ["recap", "previously"]),

	segmentModeSetting("intro"),
	segmentModeSetting("credits"),
	segmentModeSetting("recap"),
	segmentModeSetting("preview"),
	segmentModeSetting("chapter"),
	segmentModeSetting("highlight"),
);
