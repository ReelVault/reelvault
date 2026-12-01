import type { ProfilePreferenceDefaults } from "@reelvault/sdk/common";
import { type AdminPreferenceKey, type NullablePreferenceKey, PROFILE_PREFERENCE_DEFINITIONS } from "./profile-preferences.definitions";
import type { SystemSettingValue } from "./system-settings.definitions";
import { systemSettingsStore } from "./system-settings.store";

type PreferenceKey = keyof typeof PROFILE_PREFERENCE_DEFINITIONS;
type FixedPreferenceKey = Exclude<PreferenceKey, AdminPreferenceKey>;

/** The admin setting of a preference, read through the store so a runtime override wins over the shipped default. */
function adminPreferenceDefault<K extends AdminPreferenceKey>(key: K): SystemSettingValue<`profiles.defaultPreferences.${K}`> {
	return systemSettingsStore.get(`profiles.defaultPreferences.${key}`);
}

/** A cleared nullable language is "" through the settings API and null for a profile. */
function nullablePreferenceDefault(key: NullablePreferenceKey): string | null {
	const value = systemSettingsStore.get(`profiles.defaultPreferences.${key}`);

	return typeof value === "string" && value.length > 0 ? value : null;
}

/** A preference without an admin setting always uses its shipped default. */
function fixedPreferenceDefault<K extends FixedPreferenceKey>(key: K): (typeof PROFILE_PREFERENCE_DEFINITIONS)[K]["default"] {
	return PROFILE_PREFERENCE_DEFINITIONS[key].default;
}

/**
 * Admin-configurable preference defaults inherited by every profile without
 * sparse overrides. Every key is a `profiles.defaultPreferences.*` setting; the
 * shipped value, the admin flag and the nullable flag live once, in
 * `PROFILE_PREFERENCE_DEFINITIONS`.
 */
export function profileDefaultPreferences(): ProfilePreferenceDefaults {
	return {
		language: adminPreferenceDefault("language"),
		theme: adminPreferenceDefault("theme"),
		autoplay: adminPreferenceDefault("autoplay"),
		autoSkipIntro: adminPreferenceDefault("autoSkipIntro"),
		autoSkipCredits: adminPreferenceDefault("autoSkipCredits"),
		autoSkipRecap: adminPreferenceDefault("autoSkipRecap"),
		audioLanguage: nullablePreferenceDefault("audioLanguage"),
		// Fixed defaults: an unconfigured profile keeps the per-title pin behavior of earlier releases.
		audioLanguageMode: fixedPreferenceDefault("audioLanguageMode"),
		subtitleLanguage: nullablePreferenceDefault("subtitleLanguage"),
		subtitleFallbackLanguages: nullablePreferenceDefault("subtitleFallbackLanguages"),
		subtitlesEnabled: adminPreferenceDefault("subtitlesEnabled"),
		forcedSubtitlesOnly: adminPreferenceDefault("forcedSubtitlesOnly"),
		autoForcedSubtitles: adminPreferenceDefault("autoForcedSubtitles"),
		preferHearingImpaired: adminPreferenceDefault("preferHearingImpaired"),
		continueWatchingMinutes: adminPreferenceDefault("continueWatchingMinutes"),
		resumeRewindSeconds: adminPreferenceDefault("resumeRewindSeconds"),
		watchlistAutoRemoveWatched: adminPreferenceDefault("watchlistAutoRemoveWatched"),
		hideRatingOverlay: fixedPreferenceDefault("hideRatingOverlay"),
		hdrMode: fixedPreferenceDefault("hdrMode"),
		maxStreamingBitrateKbps: fixedPreferenceDefault("maxStreamingBitrateKbps"),
		mutedNotificationTypes: fixedPreferenceDefault("mutedNotificationTypes"),
		hiddenPages: fixedPreferenceDefault("hiddenPages"),
		subtitleSize: adminPreferenceDefault("subtitleSize"),
		subtitlePosition: adminPreferenceDefault("subtitlePosition"),
		subtitleColor: adminPreferenceDefault("subtitleColor"),
		subtitleBackground: adminPreferenceDefault("subtitleBackground"),
	};
}
