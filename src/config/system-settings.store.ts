import { DomainError } from "@/utils/errors/domain.errors";
import { isRecord } from "@/utils/types/type.utils";

import {
	isSystemSettingKey,
	SETTING_KEYS,
	SYSTEM_SETTINGS,
	type SystemSettingKey,
	type SystemSettingValue,
} from "./system-settings.definitions";
import type { SettingDefinition } from "./system-settings.types";
import { serializeStringArray } from "./value-codecs.utils";

/**
 * Defaults/overrides may be arrays or objects. They are returned as shallow
 * copies so a caller mutating a setting value can never corrupt the shared
 * default (or the runtime override) for everyone else. Scalars pass through
 * unchanged — this is the hottest path (every serverConfig getter).
 */
function cloneSettingValue<T>(value: T): T;
function cloneSettingValue<K extends SystemSettingKey>(value: unknown, key: K): SystemSettingValue<K>;

function cloneSettingValue(value: unknown, _key?: SystemSettingKey): unknown {
	if (Array.isArray(value)) {
		const items: unknown[] = value;
		const copy: unknown[] = [...items];

		return copy;
	}

	if (isRecord(value)) return { ...value };

	return value;
}

function throwUnknownSystemSettingKey(key: string): never {
	throw new DomainError("internal", `Unknown system setting key: ${key}`, { code: "settings.unknown_key" });
}

/**
 * String form a setting definition's `parse` accepts: strings pass through,
 * arrays are JSON-encoded, other scalars use `String`. Shared with the admin
 * service so both paths serialize raw input identically.
 */
export function serializeSettingValue(value: unknown): string {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return serializeStringArray(value);
	return String(value);
}

class SystemSettingsStore {
	// Settings should not expire or be evicted by a size limit — this is not a "cache" in the TTL sense,
	// but a runtime-override layer on top of the hardcoded defaults.
	// A plain Map (instead of MemoryCache) holds the overrides; get() reads the
	// resolved table below it, so the hottest path (every serverConfig getter)
	// allocates nothing for scalar settings.
	private readonly runtime = new Map<SystemSettingKey, unknown>();
	private revisionValue = 0;
	// Resolved value per key (runtime override over default), rebuilt lazily
	// whenever `revisionValue` moves. The table is internal only — get()
	// clones array/object values on the way out, so no caller ever receives
	// a reference to a stored value. It has a null prototype so a miss reads
	// as `undefined` even for keys like "__proto__" (which then throw below
	// instead of leaking inherited properties).
	private resolved: Record<string, unknown> = {};
	private resolvedRevision = -1;

	/**
	 * Bumped on every write. `get()` clones array/object values, so identity
	 * comparison cannot detect changes — consumers that derive a view from a
	 * setting (e.g. a Set) can memoize against this counter instead.
	 */
	get revision(): number {
		return this.revisionValue;
	}

	private definition<K extends SystemSettingKey = SystemSettingKey>(key: string): SettingDefinition<SystemSettingValue<K>> {
		if (!isSystemSettingKey(key)) throwUnknownSystemSettingKey(key);

		return SYSTEM_SETTINGS[key];
	}

	get<K extends SystemSettingKey>(key: K): SystemSettingValue<K>;
	get(key: string): unknown;
	get(key: string): unknown {
		if (this.resolvedRevision !== this.revisionValue) this.rebuildResolved();

		const value = this.resolved[key];
		// A stored `undefined` is a real override, so only a genuine miss
		// (no own property) is an unknown key.
		if (value === undefined && !Object.hasOwn(this.resolved, key)) throwUnknownSystemSettingKey(key);

		return cloneSettingValue(value);
	}

	private rebuildResolved(): void {
		const table: Record<string, unknown> = {};
		Object.setPrototypeOf(table, null);
		for (const key of SETTING_KEYS) {
			table[key] = SYSTEM_SETTINGS[key].default;
		}

		for (const [key, value] of this.runtime) {
			table[key] = value;
		}

		this.resolved = table;
		this.resolvedRevision = this.revisionValue;
	}

	/**
	 * Returns the value along with metadata indicating whether it originates from a runtime override or the default.
	 * Single lookup instead of separate hasCustom() + get() calls at the call site.
	 */
	getWithMeta<K extends SystemSettingKey>(key: K): { value: SystemSettingValue<K>; isCustom: boolean } {
		const { value, isCustom } = this.lookup(key);

		return { value: cloneSettingValue(value, key), isCustom };
	}

	/** The runtime override for a key, or the definition's default. */
	private lookup(key: string): { value: unknown; isCustom: boolean } {
		const def = this.definition(key);
		// The definition lookup above already rejected an unknown key; the guard
		// only tells the type system that `key` is a known one.
		const runtimeKey = isSystemSettingKey(key) ? key : undefined;
		if (this.runtime.size > 0 && runtimeKey) {
			const value = this.runtime.get(runtimeKey);
			if (value !== undefined || this.runtime.has(runtimeKey)) {
				return { value, isCustom: true };
			}
		}

		return { value: def.default, isCustom: false };
	}

	setRuntimeValue(key: SystemSettingKey, value: unknown): void {
		const def = this.definition(key);
		// Round-trip through the definition so the store can never hold an
		// invalidated value, even if a caller bypasses updateSettings().
		this.runtime.set(key, def.parse(serializeSettingValue(value)));
		this.revisionValue++;
	}

	/**
	 * Stores a value a caller already parsed through the key's definition (the
	 * admin update path). Raw input must still go through `setRuntimeValue`,
	 * which re-validates.
	 */
	setParsedRuntimeValue<K extends SystemSettingKey>(key: K, value: SystemSettingValue<K>): void {
		this.runtime.set(key, value);
		this.revisionValue++;
	}

	setRuntimeValues(values: Partial<Record<SystemSettingKey, unknown>>): void {
		for (const key of Object.keys(values)) {
			if (isSystemSettingKey(key)) {
				const value = values[key];
				if (value !== undefined) this.setRuntimeValue(key, value);
			}
		}
	}

	deleteRuntimeValues(keys: SystemSettingKey[]): void {
		for (const key of keys) {
			this.runtime.delete(key);
		}

		if (keys.length > 0) this.revisionValue++;
	}

	clearRuntimeValues(): void {
		this.runtime.clear();
		this.revisionValue++;
	}

	hasCustom(key: SystemSettingKey): boolean {
		return this.runtime.has(key);
	}
}

export const systemSettingsStore = new SystemSettingsStore();
