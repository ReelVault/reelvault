import { expect, test } from "bun:test";

import { NULLABLE_PREFERENCE_KEYS } from "./profile-preferences.definitions";

// A cleared language is stored as "" by the settings API, pruned from the
// override row and seen as null by a profile.
test("marks exactly the language preferences nullable", () => {
	expect([...NULLABLE_PREFERENCE_KEYS].toSorted()).toEqual(["audioLanguage", "subtitleFallbackLanguages", "subtitleLanguage"]);
});
