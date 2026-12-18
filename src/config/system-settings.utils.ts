import type { SettingDefinition, SettingGroup, SettingMeta, SettingOnChange } from "./system-settings.types";
import { createValueCodecs, serializeStringArray, type ValueCodec } from "./value-codecs.utils";

export type KeyedDefinition<K extends string, T> = SettingDefinition<T> & { key: K };

interface StringArrayOptions {
	/** Rejects a write containing an item the setting's own semantics cannot use. */
	validateItem?: (item: string) => boolean;
}

interface SettingBuilder {
	string<K extends string>(key: K, defaultValue: string, meta?: SettingMeta): KeyedDefinition<K, string>;
	number<K extends string>(key: K, min: number, max: number, defaultValue: number, meta?: SettingMeta): KeyedDefinition<K, number>;
	boolean<K extends string>(key: K, defaultValue: boolean, meta?: SettingMeta): KeyedDefinition<K, boolean>;
	stringArray<K extends string>(
		key: K,
		defaultValue: readonly string[],
		meta?: SettingMeta,
		options?: StringArrayOptions,
	): KeyedDefinition<K, string[]>;
	enum<K extends string, T extends string>(key: K, options: readonly T[], defaultValue: T, meta?: SettingMeta): KeyedDefinition<K, T>;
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

/** Parses with the codec and falls back when it rejects the input; validation reports the codec's verdict. */
function fromCodec<T>(codec: ValueCodec<T>, fallback: () => T) {
	return {
		parse: (raw: string): T => codec.parse(raw) ?? fallback(),
		validate: (raw: string): T | null => codec.parse(raw),
	};
}

/**
 * The declared effect for one definition: the per-key `meta.onChange` wins over
 * the creator's default, which wins over `none`. `restartRequired` is derived
 * from the class (never declared separately), and a malformed declaration fails
 * at import instead of silently skipping its side effect at write time.
 */
function resolveOnChange(
	key: string,
	meta: SettingMeta,
	creatorDefault: SettingOnChange | undefined,
): Pick<SettingDefinition, "onChange" | "restartRequired"> {
	const onChange = meta.onChange ?? creatorDefault ?? { class: "none" as const };
	const malformed =
		(onChange.class === "cache" && !(onChange.invalidate && onChange.invalidate.length > 0)) ||
		(onChange.class === "service" && !(onChange.services && onChange.services.length > 0)) ||
		((onChange.class === "none" || onChange.class === "restart") && (onChange.invalidate !== undefined || onChange.services !== undefined));
	if (malformed) throw new Error(`Setting "${key}" declares a malformed onChange effect (${onChange.class})`);

	return onChange.class === "restart" ? { onChange, restartRequired: true } : { onChange };
}

export function SystemSettingsCreator(group: SettingGroup, defaults?: { onChange?: SettingOnChange }): SettingBuilder {
	const creatorDefault = defaults?.onChange;

	return {
		string: (key, defaultValue, meta = {}) => ({
			key,
			group,
			type: "string",
			default: defaultValue,
			...meta,
			...resolveOnChange(key, meta, creatorDefault),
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
			...resolveOnChange(key, meta, creatorDefault),
			...fromCodec(codecs.number(min, max), () => defaultValue),
			serialize: (val) => String(val),
		}),
		boolean: (key, defaultValue, meta = {}) => ({
			key,
			group,
			type: "boolean",
			default: defaultValue,
			...meta,
			...resolveOnChange(key, meta, creatorDefault),
			...fromCodec(booleanCodec, () => defaultValue),
			serialize: (val) => booleanCodec.serialize(Boolean(val)),
		}),
		stringArray: (key, defaultValue, meta = {}, options = {}) => {
			const baseCodec = codecs.stringArray();
			const strictCodec = options.validateItem ? codecs.stringArray(options.validateItem) : baseCodec;

			return {
				key,
				group,
				type: "string_array",
				default: [...defaultValue],
				...meta,
				...resolveOnChange(key, meta, creatorDefault),
				// Stored legacy rows stay readable (the matcher fails closed on an unusable entry and boot warns);
				// new writes go through validate, which rejects the whole list when any entry is unusable.
				parse: (raw) => baseCodec.parse(raw) ?? [...defaultValue],
				validate: (raw) => strictCodec.parse(raw),
				serialize: serializeStringArray,
			};
		},
		enum: <K extends string, T extends string>(key: K, options: readonly T[], defaultValue: T, meta: SettingMeta = {}) => ({
			key,
			group,
			type: "enum" as const,
			options: [...options],
			default: defaultValue,
			...meta,
			...resolveOnChange(key, meta, creatorDefault),
			...fromCodec(codecs.enum(options), () => defaultValue),
			serialize: (val) => String(val),
		}),
	};
}
