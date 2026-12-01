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
 * masks the sensitive fields the owning validator knows about.
 */
export type SettingRedaction = "secret" | "structured";

/** Optional metadata a definition can carry for clients (see `SettingDefinition`). */
export interface SettingMeta {
	unit?: string;
	restartRequired?: boolean;
	/** Sensitive value: the definition, not the call site, decides how it is masked. */
	redaction?: SettingRedaction;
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
