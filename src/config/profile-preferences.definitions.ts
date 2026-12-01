import { createValueCodecs } from "./value-codecs.utils";

export const PROFILE_THEME_OPTIONS = ["system", "light", "dark"] as const;

export const SUBTITLE_SIZE_OPTIONS = ["small", "normal", "large", "extra-large"] as const;

export const SUBTITLE_POSITION_OPTIONS = ["bottom", "top", "middle"] as const;

export const SUBTITLE_COLOR_OPTIONS = ["white", "yellow", "cyan", "green"] as const;

export const SUBTITLE_BACKGROUND_OPTIONS = ["none", "semi", "solid"] as const;

export const HDR_MODE_OPTIONS = ["auto", "toneMapToSdr"] as const;

export const AUDIO_LANGUAGE_MODE_OPTIONS = ["pinned", "profile", "original"] as const;

export type ProfilePreferenceFieldValue = string | number | boolean | null;

/**
 * One profile preference: its storage codec, the value a profile without an
 * override starts from, and whether an administrator may change that value
 * through the matching `profiles.defaultPreferences.<key>` server setting.
 *
 * This table is the only place a preference key is declared. The settings
 * definitions and `profileDefaultPreferences()` read it, so a new preference
 * cannot ship with a default that exists in one place but not the other.
 */
export interface ProfilePreferenceDefinition<T extends ProfilePreferenceFieldValue = ProfilePreferenceFieldValue> {
	parse(raw: string): T | null;
	serialize(value: T): string;
	/** Effective value for a profile without an override while the setting keeps its shipped default. */
	readonly default: T;
	/** Whether `profiles.defaultPreferences.<key>` exists and overrides `default`. */
	readonly adminDefault: boolean;
	/** A cleared string is stored as null and removed from the override row. */
	readonly nullable?: boolean;
	/** Values an enum preference accepts. */
	readonly options?: readonly string[];
	/** Inclusive bounds of a number preference. */
	readonly min?: number;
	readonly max?: number;
}

const codecs = createValueCodecs();
const booleanCodec = codecs.boolean();

export const PROFILE_PREFERENCE_DEFINITIONS = {
	language: { ...codecs.string(), default: "en", adminDefault: true },
	theme: { ...codecs.enum(PROFILE_THEME_OPTIONS), default: "system", adminDefault: true, options: PROFILE_THEME_OPTIONS },
	autoplay: { ...booleanCodec, default: false, adminDefault: true },
	autoSkipIntro: { ...booleanCodec, default: false, adminDefault: true },
	autoSkipCredits: { ...booleanCodec, default: false, adminDefault: true },
	autoSkipRecap: { ...booleanCodec, default: false, adminDefault: true },
	audioLanguage: { ...codecs.nullableString(), default: null, adminDefault: true, nullable: true },
	audioLanguageMode: {
		...codecs.enum(AUDIO_LANGUAGE_MODE_OPTIONS),
		default: "pinned",
		adminDefault: false,
		options: AUDIO_LANGUAGE_MODE_OPTIONS,
	},
	subtitleLanguage: { ...codecs.nullableString(), default: null, adminDefault: true, nullable: true },
	subtitleFallbackLanguages: { ...codecs.nullableString(), default: null, adminDefault: true, nullable: true },
	mutedNotificationTypes: { ...codecs.string(), default: "", adminDefault: false },
	hiddenPages: { ...codecs.string(), default: "", adminDefault: false },
	subtitlesEnabled: { ...booleanCodec, default: true, adminDefault: true },
	forcedSubtitlesOnly: { ...booleanCodec, default: false, adminDefault: true },
	autoForcedSubtitles: { ...booleanCodec, default: true, adminDefault: true },
	preferHearingImpaired: { ...booleanCodec, default: false, adminDefault: true },
	continueWatchingMinutes: { ...codecs.number(0, 240), default: 2, adminDefault: true, min: 0, max: 240 },
	resumeRewindSeconds: { ...codecs.number(0, 30), default: 0, adminDefault: true, min: 0, max: 30 },
	watchlistAutoRemoveWatched: { ...booleanCodec, default: false, adminDefault: true },
	hideRatingOverlay: { ...booleanCodec, default: false, adminDefault: false },
	hdrMode: { ...codecs.enum(HDR_MODE_OPTIONS), default: "auto", adminDefault: false, options: HDR_MODE_OPTIONS },
	maxStreamingBitrateKbps: { ...codecs.number(0, 50000), default: 0, adminDefault: false, min: 0, max: 50000 },
	subtitleSize: { ...codecs.enum(SUBTITLE_SIZE_OPTIONS), default: "normal", adminDefault: true, options: SUBTITLE_SIZE_OPTIONS },
	subtitlePosition: {
		...codecs.enum(SUBTITLE_POSITION_OPTIONS),
		default: "bottom",
		adminDefault: true,
		options: SUBTITLE_POSITION_OPTIONS,
	},
	subtitleColor: { ...codecs.enum(SUBTITLE_COLOR_OPTIONS), default: "white", adminDefault: true, options: SUBTITLE_COLOR_OPTIONS },
	subtitleBackground: {
		...codecs.enum(SUBTITLE_BACKGROUND_OPTIONS),
		default: "semi",
		adminDefault: true,
		options: SUBTITLE_BACKGROUND_OPTIONS,
	},
} as const satisfies Record<string, ProfilePreferenceDefinition>;

export type ProfilePreferenceKey = keyof typeof PROFILE_PREFERENCE_DEFINITIONS;

/** A preference whose `profiles.defaultPreferences.<key>` setting overrides its shipped default. */
export type AdminPreferenceKey = {
	[K in ProfilePreferenceKey]: (typeof PROFILE_PREFERENCE_DEFINITIONS)[K]["adminDefault"] extends true ? K : never;
}[ProfilePreferenceKey];

/** A preference whose cleared value a profile sees as null instead of an empty string. */
export type NullablePreferenceKey = {
	[K in ProfilePreferenceKey]: (typeof PROFILE_PREFERENCE_DEFINITIONS)[K] extends { readonly nullable: true } ? K : never;
}[ProfilePreferenceKey];

/** A nullable preference is stored as "" by the settings API and as null by a profile. */
export function nullablePreferenceSettingDefault(value: string | null): string {
	return value ?? "";
}

export function isProfilePreferenceKey(key: string): key is ProfilePreferenceKey {
	return Object.hasOwn(PROFILE_PREFERENCE_DEFINITIONS, key);
}

export function isNullablePreferenceKey(key: ProfilePreferenceKey): key is NullablePreferenceKey {
	const definition: ProfilePreferenceDefinition = PROFILE_PREFERENCE_DEFINITIONS[key];

	return definition.nullable === true;
}

/** Preference keys whose cleared value is stored as an absent override, never a row. */
export const NULLABLE_PREFERENCE_KEYS: ReadonlySet<ProfilePreferenceKey> = new Set(
	Object.keys(PROFILE_PREFERENCE_DEFINITIONS)
		.filter((key): key is ProfilePreferenceKey => isProfilePreferenceKey(key))
		.filter((key): key is NullablePreferenceKey => isNullablePreferenceKey(key)),
);

export function parseProfilePreference(key: ProfilePreferenceKey, raw: string): ProfilePreferenceFieldValue | null {
	const definition: ProfilePreferenceDefinition = PROFILE_PREFERENCE_DEFINITIONS[key];

	return definition.parse(raw);
}

export function serializeProfilePreference(key: ProfilePreferenceKey, value: ProfilePreferenceFieldValue): string {
	const definition: ProfilePreferenceDefinition = PROFILE_PREFERENCE_DEFINITIONS[key];

	return definition.serialize(value);
}
