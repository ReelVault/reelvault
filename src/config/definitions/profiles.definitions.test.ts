import { expect, test } from "bun:test";

import { PROFILES_SETTINGS_DEFINITIONS } from "@/config/definitions/profiles.definitions";
import { isProfilePreferenceKey, PROFILE_PREFERENCE_DEFINITIONS } from "@/config/profile-preferences.definitions";

// The settings API stores a cleared nullable language as "" while a profile sees null.
const PREFERENCE_SETTING_PREFIX = "profiles.defaultPreferences.";

const preferences = new Map(
	Object.keys(PROFILE_PREFERENCE_DEFINITIONS)
		.filter(isProfilePreferenceKey)
		.map((key) => [key, PROFILE_PREFERENCE_DEFINITIONS[key]]),
);
const settings = new Map(Object.entries(PROFILES_SETTINGS_DEFINITIONS));

test("every preference has an admin setting exactly when its catalogue entry says it does", () => {
	const expected = [...preferences]
		.filter(([, definition]) => definition.adminDefault)
		.map(([key]) => `${PREFERENCE_SETTING_PREFIX}${key}`)
		.toSorted();
	const actual = [...settings.keys()].filter((key) => key.startsWith(PREFERENCE_SETTING_PREFIX)).toSorted();

	expect(actual).toEqual(expected);
});

test("every admin preference setting ships the catalogue default", () => {
	for (const [key, definition] of preferences) {
		if (!definition.adminDefault) continue;

		expect(settings.get(`${PREFERENCE_SETTING_PREFIX}${key}`)?.default).toEqual(definition.default ?? "");
	}
});
