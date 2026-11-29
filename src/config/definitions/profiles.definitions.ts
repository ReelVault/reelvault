import {
	PROFILE_THEME_OPTIONS,
	SUBTITLE_BACKGROUND_OPTIONS,
	SUBTITLE_COLOR_OPTIONS,
	SUBTITLE_POSITION_OPTIONS,
	SUBTITLE_SIZE_OPTIONS,
} from "@/config/profile-preferences.definitions";
import { defineSettings, SystemSettingsCreator } from "@/config/system-settings.utils";

const creator = SystemSettingsCreator("playback_defaults");
// Administrative quota — belongs with the other system-level knobs, not the
// per-profile playback defaults.
const systemCreator = SystemSettingsCreator("system");

export const PROFILES_SETTINGS_DEFINITIONS = defineSettings(
	// 0 = no limit (default keeps unattended instances from unbounded profile growth).
	systemCreator.number("profiles.maxProfilesPerUser", 0, 100, 20),
	creator.string("profiles.defaultPreferences.language", "en"),
	creator.enum("profiles.defaultPreferences.theme", [...PROFILE_THEME_OPTIONS], "system"),
	creator.boolean("profiles.defaultPreferences.autoplay", false),
	creator.boolean("profiles.defaultPreferences.autoSkipIntro", false),
	creator.boolean("profiles.defaultPreferences.autoSkipCredits", false),
	creator.boolean("profiles.defaultPreferences.autoSkipRecap", false),
	creator.string("profiles.defaultPreferences.audioLanguage", ""),
	creator.string("profiles.defaultPreferences.subtitleLanguage", ""),
	creator.string("profiles.defaultPreferences.subtitleFallbackLanguages", ""),
	creator.boolean("profiles.defaultPreferences.subtitlesEnabled", true),
	creator.boolean("profiles.defaultPreferences.forcedSubtitlesOnly", false),
	creator.boolean("profiles.defaultPreferences.autoForcedSubtitles", true),
	creator.boolean("profiles.defaultPreferences.preferHearingImpaired", false),
	creator.number("profiles.defaultPreferences.continueWatchingMinutes", 0, 240, 2),
	creator.number("profiles.defaultPreferences.resumeRewindSeconds", 0, 30, 0),
	creator.boolean("profiles.defaultPreferences.watchlistAutoRemoveWatched", false),
	creator.enum("profiles.defaultPreferences.subtitleSize", [...SUBTITLE_SIZE_OPTIONS], "normal"),
	creator.enum("profiles.defaultPreferences.subtitlePosition", [...SUBTITLE_POSITION_OPTIONS], "bottom"),
	creator.enum("profiles.defaultPreferences.subtitleColor", [...SUBTITLE_COLOR_OPTIONS], "white"),
	creator.enum("profiles.defaultPreferences.subtitleBackground", [...SUBTITLE_BACKGROUND_OPTIONS], "semi"),
);
