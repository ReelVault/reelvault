import { SystemSettingsCreator } from "@/config/system-settings.utils";

const creator = SystemSettingsCreator("markers");

/** Timeline segment kinds the player can auto-skip, offer or hide. */
export const SEGMENT_TYPES = ["intro", "credits", "recap", "preview", "chapter", "highlight"] as const;
export type SegmentType = (typeof SEGMENT_TYPES)[number];

export const SEGMENT_MODES = ["auto", "ask", "never"] as const;
export type SegmentMode = (typeof SEGMENT_MODES)[number];

/** Empty means unset: fall back to the profile's existing autoSkip preferences. */
const SEGMENT_MODE_SETTING_OPTIONS = ["", ...SEGMENT_MODES] as const;

function segmentModeSetting(type: SegmentType) {
	const key = `markers.segmentMode.${type}`;
	return creator.enum(key, [...SEGMENT_MODE_SETTING_OPTIONS], "");
}

/**
 * Chapter-title keywords for automatic intro/credits/recap markers, matched
 * against the FIRST word of a named chapter (case- and diacritics-insensitive).
 * English defaults on purpose — the server ships no language-specific word
 * lists; extend these in the admin panel with your language's terms.
 */
export const MARKERS_SETTINGS_DEFINITIONS = {
	"markers.introKeywords": creator.stringArray("markers.introKeywords", ["intro", "opening", "op"]),
	"markers.creditsKeywords": creator.stringArray("markers.creditsKeywords", ["credits", "credit", "ending", "outro"]),
	"markers.recapKeywords": creator.stringArray("markers.recapKeywords", ["recap", "previously"]),

	"markers.segmentMode.intro": segmentModeSetting("intro"),
	"markers.segmentMode.credits": segmentModeSetting("credits"),
	"markers.segmentMode.recap": segmentModeSetting("recap"),
	"markers.segmentMode.preview": segmentModeSetting("preview"),
	"markers.segmentMode.chapter": segmentModeSetting("chapter"),
	"markers.segmentMode.highlight": segmentModeSetting("highlight"),
} as const;
