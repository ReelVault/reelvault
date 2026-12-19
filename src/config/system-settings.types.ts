export type SettingGroup =
	| "streaming"
	| "scanning"
	| "markers"
	| "downloads"
	| "trickplay"
	| "images"
	| "workers"
	| "playback_defaults"
	| "resources"
	| "system"
	| "network";

/** The CPU profiles, as values — one source for the setting definition, the
 * reader's validator and the budget formulas' type. */
export const CPU_PROFILE_OPTIONS = ["conservative", "balanced", "performance", "custom"] as const;

export type CpuProfile = (typeof CPU_PROFILE_OPTIONS)[number];

type SettingType = "string" | "number" | "boolean" | "enum" | "string_array";

/**
 * How a generic settings view, export or audit snapshot publishes a sensitive value.
 * `secret` replaces the whole value with a marker; `structured` keeps the shape and
 * masks the sensitive fields the owning validator knows about; `url` keeps only the origin.
 */
export type SettingRedaction = "secret" | "structured" | "url";

/**
 * What a write to a setting must do beyond storing the value. Every definition
 * declares one class (see `SettingOnChange`); the settings service derives the
 * side effects from these declarations, so no write path keeps its own key list.
 */
export type SettingEffectClass = "none" | "cache" | "service" | "restart";

/** Cache domains a `cache`-class write flushes before the response returns. */
export type SettingCacheDomain = "responseBodies" | "facets" | "filterOptions" | "providerDetails";

/** Runtime services a `service`-class write must re-arm or reload. */
export type SettingServiceAction =
	| "watcherSync"
	| "ffmpegReload"
	| "logLevel"
	| "monitoring"
	| "rescue"
	| "cpuMetrics"
	| "twoFactorEnforcement";

export interface SettingOnChange {
	class: SettingEffectClass;
	/** Cache domains to flush; required for class `cache`, absent otherwise. */
	invalidate?: readonly SettingCacheDomain[];
	/** Service actions to run; required for class `service`, absent otherwise. */
	services?: readonly SettingServiceAction[];
}

/** Optional metadata a definition can carry for clients (see `SettingDefinition`). */
export interface SettingMeta {
	unit?: string;
	restartRequired?: boolean;
	/** Sensitive value: the definition, not the call site, decides how it is masked. */
	redaction?: SettingRedaction;
	/** Write side effects; `restart` is the boot/live split (see `SettingDefinition.restartRequired`). */
	onChange?: SettingOnChange;
}

export interface SettingDefinition<T = unknown> {
	key: string;
	group: SettingGroup;
	type: SettingType;
	default: T;
	options?: string[]; // for enum
	/** Inclusive bounds of a `number` setting (what `validate` accepts). */
	min?: number;
	max?: number;
	/** Display unit of a number setting (`ms`, `s`, `days`, ...). */
	unit?: string;
	/**
	 * The write side effects this setting declares. `restart` means the value is
	 * read only at boot (`bootConfig`); every other class is read live through
	 * the store on every use.
	 */
	onChange: SettingOnChange;
	/** The value is read only at startup or when a session begins, so a change takes effect after a restart. */
	restartRequired?: boolean;
	/** Set when a reads/exports/audit snapshot must mask the value; see `SettingRedaction`. */
	redaction?: SettingRedaction;
	/**
	 * Lenient decode of a stored/legacy value — falls back to `default` so boot
	 * never fails on a corrupt row. Update paths must use `validate` instead.
	 */
	parse: (raw: string) => T;
	/** Strict validation of a client-supplied value; `null` means invalid. */
	validate: (raw: string) => T | null;
	serialize: (val: unknown) => string;
}
