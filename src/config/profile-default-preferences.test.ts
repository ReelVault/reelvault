import { afterEach, beforeEach, expect, test } from "bun:test";
import { profileDefaultPreferences } from "@/config/profile-default-preferences.config";
import { isNullablePreferenceKey, isProfilePreferenceKey, PROFILE_PREFERENCE_DEFINITIONS } from "@/config/profile-preferences.definitions";
import { systemSettingsStore } from "@/config/system-settings.store";

const PREFERENCE_SETTING_PREFIX = "profiles.defaultPreferences.";

beforeEach(() => {
	systemSettingsStore.clearRuntimeValues();
});

afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
});

test("a profile without overrides starts from the shipped defaults", () => {
	expect(profileDefaultPreferences()).toEqual({
		language: "en",
		theme: "system",
		autoplay: false,
		autoSkipIntro: false,
		autoSkipCredits: false,
		autoSkipRecap: false,
		audioLanguage: null,
		audioLanguageMode: "pinned",
		subtitleLanguage: null,
		subtitleFallbackLanguages: null,
		mutedNotificationTypes: "",
		hiddenPages: "",
		subtitlesEnabled: true,
		forcedSubtitlesOnly: false,
		autoForcedSubtitles: true,
		preferHearingImpaired: false,
		continueWatchingMinutes: 2,
		resumeRewindSeconds: 0,
		watchlistAutoRemoveWatched: false,
		hideRatingOverlay: false,
		hdrMode: "auto",
		maxStreamingBitrateKbps: 0,
		subtitleSize: "normal",
		subtitlePosition: "bottom",
		subtitleColor: "white",
		subtitleBackground: "semi",
	});
});

test("an administrator setting overrides the shipped default of every codec type", () => {
	systemSettingsStore.setRuntimeValue("profiles.defaultPreferences.theme", "dark");
	systemSettingsStore.setRuntimeValue("profiles.defaultPreferences.continueWatchingMinutes", 17);
	systemSettingsStore.setRuntimeValue("profiles.defaultPreferences.audioLanguage", "pl");
	systemSettingsStore.setRuntimeValue("profiles.defaultPreferences.autoplay", true);

	const defaults = profileDefaultPreferences();

	expect(defaults.theme).toBe("dark");
	expect(defaults.continueWatchingMinutes).toBe(17);
	expect(defaults.audioLanguage).toBe("pl");
	expect(defaults.autoplay).toBe(true);
});

test("a cleared nullable language setting reaches the profile as null", () => {
	systemSettingsStore.setRuntimeValue("profiles.defaultPreferences.subtitleLanguage", "");

	expect(profileDefaultPreferences().subtitleLanguage).toBeNull();
});

test("a cleared value reaches the profile as null for every nullable preference", () => {
	const nullableKeys = Object.keys(PROFILE_PREFERENCE_DEFINITIONS).filter(isProfilePreferenceKey).filter(isNullablePreferenceKey);

	for (const key of nullableKeys) {
		systemSettingsStore.setRuntimeValue(`${PREFERENCE_SETTING_PREFIX}${key}`, "");
		expect(profileDefaultPreferences()[key]).toBeNull();
	}
});

test("every catalogue preference has a default", () => {
	const defaults = profileDefaultPreferences();
	const missing = Object.keys(PROFILE_PREFERENCE_DEFINITIONS).filter((key) => !Object.hasOwn(defaults, key));

	expect(missing).toEqual([]);
});
