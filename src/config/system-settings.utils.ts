import type { SettingDefinition, SettingGroup, SettingMeta } from "./system-settings.types";
import { createValueCodecs, serializeStringArray, type ValueCodec } from "./value-codecs.utils";

export type KeyedDefinition<K extends string, T> = SettingDefinition<T> & { key: K };

interface SettingBuilder {
	string<K extends string>(key: K, defaultValue: string, meta?: SettingMeta): KeyedDefinition<K, string>;
	number<K extends string>(key: K, min: number, max: number, defaultValue: number, meta?: SettingMeta): KeyedDefinition<K, number>;
	boolean<K extends string>(key: K, defaultValue: boolean, meta?: SettingMeta): KeyedDefinition<K, boolean>;
	stringArray<K extends string>(key: K, defaultValue: readonly string[]): KeyedDefinition<K, string[]>;
	enum<K extends string, T extends string>(key: K, options: readonly T[], defaultValue: T): KeyedDefinition<K, T>;
}

/** Builds a settings record from each definition's own key, so the two cannot drift apart. */
export function defineSettings<const T extends ReadonlyArray<{ key: string }>>(
	...defs: T
): {
	[K in T[number] as K["key"]]: K;
};
export function defineSettings(...defs: ReadonlyArray<{ key: string }>) {
	return Object.fromEntries(defs.map((def) => [def.key, def]));
}

const codecs = createValueCodecs();
const stringCodec = codecs.string();
const booleanCodec = codecs.boolean();
const stringArrayCodec = codecs.stringArray();

/** Parses with the codec and falls back when it rejects the input; validation reports the codec's verdict. */
function fromCodec<T>(codec: ValueCodec<T>, fallback: () => T) {
	return {
		parse: (raw: string): T => codec.parse(raw) ?? fallback(),
		validate: (raw: string): T | null => codec.parse(raw),
	};
}

export function SystemSettingsCreator(group: SettingGroup): SettingBuilder {
	return {
		string: (key, defaultValue, meta = {}) => ({
			key,
			group,
			type: "string",
			default: defaultValue,
			...meta,
			parse: (raw) => stringCodec.parse(raw) ?? (defaultValue === "" ? "" : defaultValue.trim()),
			// A setting whose default is empty must accept "" as a real value (e.g. hwaccelDevice);
			// every other string setting still rejects an empty input.
			validate: (raw) => stringCodec.parse(raw) ?? (defaultValue === "" ? "" : null),
			serialize: (val) => stringCodec.serialize(String(val)),
		}),
		number: (key, min, max, defaultValue, meta = {}) => ({
			key,
			group,
			type: "number",
			default: defaultValue,
			min,
			max,
			...meta,
			...fromCodec(codecs.number(min, max), () => defaultValue),
			serialize: (val) => String(val),
		}),
		boolean: (key, defaultValue, meta = {}) => ({
			key,
			group,
			type: "boolean",
			default: defaultValue,
			...meta,
			...fromCodec(booleanCodec, () => defaultValue),
			serialize: (val) => booleanCodec.serialize(Boolean(val)),
		}),
		stringArray: (key, defaultValue) => ({
			key,
			group,
			type: "string_array",
			default: [...defaultValue],
			...fromCodec(stringArrayCodec, () => [...defaultValue]),
			serialize: serializeStringArray,
		}),
		enum: <K extends string, T extends string>(key: K, options: readonly T[], defaultValue: T) => ({
			key,
			group,
			type: "enum" as const,
			options: [...options],
			default: defaultValue,
			...fromCodec(codecs.enum(options), () => defaultValue),
			serialize: (val) => String(val),
		}),
	};
}
