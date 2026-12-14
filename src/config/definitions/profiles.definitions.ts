import { nullablePreferenceSettingDefault, PROFILE_PREFERENCE_DEFINITIONS } from "@/config/profile-preferences.definitions";
import { defineSettings, SystemSettingsCreator } from "@/config/system-settings.utils";

const creator = SystemSettingsCreator("playback_defaults", { onChange: { class: "cache", invalidate: ["responseBodies"] } });
// Administrative quota — belongs with the other system-level knobs, not the
// per-profile playback defaults.
const systemCreator = SystemSettingsCreator("system");
const preference = PROFILE_PREFERENCE_DEFINITIONS;

/**
 * Every administrator-configurable profile default. The key and its default
 * come from `PROFILE_PREFERENCE_DEFINITIONS`, so a preference has one shipped
 * value whether it is read through the settings API or by a profile without an
 * override; a preference marked `adminDefault: false` has no setting here.
 */
export const PROFILES_SETTINGS_DEFINITIONS = defineSettings(
	// 0 = no limit (default keeps unattended instances from unbounded profile growth).
	systemCreator.number("profiles.maxProfilesPerUser", 0, 100, 20),
	creator.string("profiles.defaultPreferences.language", preference.language.default),
	creator.enum("profiles.defaultPreferences.theme", preference.theme.options, preference.theme.default),
	creator.boolean("profiles.defaultPreferences.autoplay", preference.autoplay.default),
	creator.boolean("profiles.defaultPreferences.autoSkipIntro", preference.autoSkipIntro.default),
	creator.boolean("profiles.defaultPreferences.autoSkipCredits", preference.autoSkipCredits.default),
	creator.boolean("profiles.defaultPreferences.autoSkipRecap", preference.autoSkipRecap.default),
	// Nullable languages are stored as "" by the settings API and as null by a profile.
	creator.string("profiles.defaultPreferences.audioLanguage", nullablePreferenceSettingDefault(preference.audioLanguage.default)),
	creator.string("profiles.defaultPreferences.subtitleLanguage", nullablePreferenceSettingDefault(preference.subtitleLanguage.default)),
	creator.string(
		"profiles.defaultPreferences.subtitleFallbackLanguages",
		nullablePreferenceSettingDefault(preference.subtitleFallbackLanguages.default),
	),
	creator.boolean("profiles.defaultPreferences.subtitlesEnabled", preference.subtitlesEnabled.default),
	creator.boolean("profiles.defaultPreferences.forcedSubtitlesOnly", preference.forcedSubtitlesOnly.default),
	creator.boolean("profiles.defaultPreferences.autoForcedSubtitles", preference.autoForcedSubtitles.default),
	creator.boolean("profiles.defaultPreferences.preferHearingImpaired", preference.preferHearingImpaired.default),
	creator.number(
		"profiles.defaultPreferences.continueWatchingMinutes",
		preference.continueWatchingMinutes.min,
		preference.continueWatchingMinutes.max,
		preference.continueWatchingMinutes.default,
	),
	creator.number(
		"profiles.defaultPreferences.resumeRewindSeconds",
		preference.resumeRewindSeconds.min,
		preference.resumeRewindSeconds.max,
		preference.resumeRewindSeconds.default,
	),
	creator.boolean("profiles.defaultPreferences.watchlistAutoRemoveWatched", preference.watchlistAutoRemoveWatched.default),
	creator.enum("profiles.defaultPreferences.subtitleSize", preference.subtitleSize.options, preference.subtitleSize.default),
	creator.enum("profiles.defaultPreferences.subtitlePosition", preference.subtitlePosition.options, preference.subtitlePosition.default),
	creator.enum("profiles.defaultPreferences.subtitleColor", preference.subtitleColor.options, preference.subtitleColor.default),
	creator.enum(
		"profiles.defaultPreferences.subtitleBackground",
		preference.subtitleBackground.options,
		preference.subtitleBackground.default,
	),
);
