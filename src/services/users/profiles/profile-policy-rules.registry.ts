import {
	type ErrorCode,
	PLUGIN_PROFILE_POLICY_RULE_MAX_ARRAY_ITEMS,
	PLUGIN_PROFILE_POLICY_RULE_MAX_DESCRIPTION_LENGTH,
	PLUGIN_PROFILE_POLICY_RULE_MAX_LABEL_LENGTH,
	PLUGIN_PROFILE_POLICY_RULE_MAX_STRING_LENGTH,
	type ProfilePolicyRuleDefinition,
	type ProfilePolicyRuleValue,
} from "@reelvault/sdk/common";
import { validatePluginProfilePolicyRuleDefault } from "@reelvault/sdk/plugin";

import { CORE_POLICY_RULE_KEYS } from "@/config/profile-policy-rules.config";
import { createValueCodecs } from "@/config/value-codecs.utils";
import { DomainError } from "@/utils/errors/domain.errors";

type RuleType = ProfilePolicyRuleDefinition["type"];

/** A rule with its validator. The public shape (`toPublicDefinition`) drops the function. */
export interface PolicyRuleDefinition<T extends ProfilePolicyRuleValue = ProfilePolicyRuleValue> {
	readonly key: string;
	readonly type: RuleType;
	readonly default: T;
	readonly options?: readonly string[] | undefined;
	readonly min?: number | undefined;
	readonly max?: number | undefined;
	readonly unit?: string | undefined;
	readonly dependsOn?: string | undefined;
	readonly label?: string | undefined;
	readonly description?: string | undefined;
	readonly source: string;
	/** Returns the normalized value, or `null` when the input is not acceptable. */
	readonly validate: (value: unknown) => T | null;
}

export type PolicyRuleInput<T extends ProfilePolicyRuleValue = ProfilePolicyRuleValue> = Omit<PolicyRuleDefinition<T>, "source">;

const codecs = createValueCodecs();
const booleanCodec = codecs.boolean();

/** Builders shared by core and plugin rules, so both validate the same way. */
export const policyRule = {
	boolean(key: string, defaultValue: boolean, extra: { dependsOn?: string } = {}): PolicyRuleInput<boolean> {
		return { key, type: "boolean", default: defaultValue, ...extra, validate: booleanCodec.accept };
	},

	number(
		key: string,
		min: number,
		max: number,
		defaultValue: number,
		extra: { unit?: string; dependsOn?: string } = {},
	): PolicyRuleInput<number> {
		return {
			key,
			type: "number",
			default: defaultValue,
			min,
			max,
			...extra,
			validate: codecs.number(min, max).accept,
		};
	},

	string(key: string, defaultValue: string, extra: { maxLength?: number; dependsOn?: string } = {}): PolicyRuleInput<string> {
		const maxLength = Math.min(
			extra.maxLength ?? PLUGIN_PROFILE_POLICY_RULE_MAX_STRING_LENGTH,
			PLUGIN_PROFILE_POLICY_RULE_MAX_STRING_LENGTH,
		);

		return {
			key,
			type: "string",
			default: defaultValue,
			...(extra.dependsOn ? { dependsOn: extra.dependsOn } : {}),
			validate: (value) => (typeof value === "string" && value.length <= maxLength ? value : null),
		};
	},

	enum<T extends string>(key: string, options: readonly T[], defaultValue: T, extra: { dependsOn?: string } = {}): PolicyRuleInput<T> {
		return {
			key,
			type: "enum",
			default: defaultValue,
			options,
			...extra,
			validate: codecs.enum(options).accept,
		};
	},

	/** Trims every item and drops duplicates; an empty item or an over-long list is refused. */
	stringArray(
		key: string,
		defaultValue: readonly string[],
		extra: { maxItems?: number; maxItemLength?: number; options?: readonly string[]; dependsOn?: string } = {},
	): PolicyRuleInput<string[]> {
		const maxItems = Math.min(extra.maxItems ?? PLUGIN_PROFILE_POLICY_RULE_MAX_ARRAY_ITEMS, PLUGIN_PROFILE_POLICY_RULE_MAX_ARRAY_ITEMS);
		const maxItemLength = Math.min(
			extra.maxItemLength ?? PLUGIN_PROFILE_POLICY_RULE_MAX_STRING_LENGTH,
			PLUGIN_PROFILE_POLICY_RULE_MAX_STRING_LENGTH,
		);

		return {
			key,
			type: "string_array",
			default: [...defaultValue],
			...(extra.options ? { options: extra.options } : {}),
			...(extra.dependsOn ? { dependsOn: extra.dependsOn } : {}),
			validate: (value) => {
				if (!Array.isArray(value) || value.length > maxItems) return null;
				const items: string[] = [];
				for (const item of value) {
					if (typeof item !== "string") return null;
					const trimmed = item.trim();
					if (trimmed.length === 0 || trimmed.length > maxItemLength) return null;
					if (!items.includes(trimmed)) items.push(trimmed);
				}

				return items;
			},
		};
	},
};

/**
 * Turns a plugin's declarative rule into a validated one under its full key.
 * A default of the wrong type is refused at registration, not at first use.
 */
export function ruleFromPluginInput(
	fullKey: string,
	input: {
		type: RuleType;
		default: ProfilePolicyRuleValue;
		options?: readonly string[] | undefined;
		min?: number | undefined;
		max?: number | undefined;
		unit?: string | undefined;
		dependsOn?: string | undefined;
		label?: string | undefined;
		description?: string | undefined;
	},
): PolicyRuleInput {
	const text: { label?: string | undefined; description?: string | undefined } = {};
	if (input.label) text.label = input.label.slice(0, PLUGIN_PROFILE_POLICY_RULE_MAX_LABEL_LENGTH);
	if (input.description) text.description = input.description.slice(0, PLUGIN_PROFILE_POLICY_RULE_MAX_DESCRIPTION_LENGTH);

	return { ...typedRuleFromPluginInput(fullKey, input), ...text };
}

function typedRuleFromPluginInput(fullKey: string, input: Parameters<typeof ruleFromPluginInput>[1]): PolicyRuleInput {
	// The shared validator owns both default gates (type match, then the rule's
	// own bounds) with the production codes and messages; the registry still
	// runs the built validator closure at registration as its own gate. The
	// type guards below only narrow the value for the builders.
	const refusal = validatePluginProfilePolicyRuleDefault({ ...input, key: fullKey });
	if (refusal !== null) throw invalidRule(refusal.code, refusal.message, fullKey);

	const extra = input.dependsOn ? { dependsOn: input.dependsOn } : {};
	const mismatch = () => invalidRule("profile_policy.rule_invalid_default", "Profile policy rule default does not match its type", fullKey);
	switch (input.type) {
		case "boolean":
			if (typeof input.default !== "boolean") throw mismatch();
			return policyRule.boolean(fullKey, input.default, extra);
		case "number":
			if (typeof input.default !== "number") throw mismatch();
			return policyRule.number(fullKey, input.min ?? Number.MIN_SAFE_INTEGER, input.max ?? Number.MAX_SAFE_INTEGER, input.default, {
				...extra,
				...(input.unit ? { unit: input.unit } : {}),
			});
		case "string":
			if (typeof input.default !== "string") throw mismatch();
			return policyRule.string(fullKey, input.default, extra);
		case "enum":
			if (typeof input.default !== "string" || !input.options?.length) throw mismatch();
			return policyRule.enum(fullKey, input.options, input.default, extra);
		case "string_array":
			if (!Array.isArray(input.default)) throw mismatch();
			return policyRule.stringArray(fullKey, input.default, { ...extra, ...(input.options ? { options: input.options } : {}) });
		default:
			throw mismatch();
	}
}

const CORE_RULES: readonly PolicyRuleInput[] = [
	policyRule.boolean(CORE_POLICY_RULE_KEYS.restrictRatings, false),
	policyRule.stringArray(CORE_POLICY_RULE_KEYS.allowedRatings, [], {
		maxItemLength: 32,
		dependsOn: CORE_POLICY_RULE_KEYS.restrictRatings,
	}),
	policyRule.boolean(CORE_POLICY_RULE_KEYS.includeUnrated, true, { dependsOn: CORE_POLICY_RULE_KEYS.restrictRatings }),
	policyRule.boolean(CORE_POLICY_RULE_KEYS.blockPlayback, false),
	policyRule.boolean(CORE_POLICY_RULE_KEYS.blockDownloads, false),
	policyRule.boolean(CORE_POLICY_RULE_KEYS.blockProfileCreation, false),
	policyRule.boolean(CORE_POLICY_RULE_KEYS.lockSwitching, false),
];

const CORE_SOURCE = "core";

function invalidRule(code: ErrorCode, message: string, key: string): DomainError {
	return new DomainError("validation", message, { code, params: { key } });
}

/**
 * Every rule a profile policy can set. Core rules are registered once; a plugin
 * adds rules under `plugin.<pluginId>.` while it is enabled and loses them when
 * it is disabled. Stored values of a missing rule are kept untouched, so
 * re-enabling the plugin restores them.
 */
class ProfilePolicyRuleRegistry {
	readonly #rules = new Map<string, PolicyRuleDefinition>();
	#generation = 0;

	constructor() {
		for (const rule of CORE_RULES) this.#rules.set(rule.key, { ...rule, source: CORE_SOURCE });
	}

	list(): PolicyRuleDefinition[] {
		return [...this.#rules.values()];
	}

	get(key: string): PolicyRuleDefinition | undefined {
		return this.#rules.get(key);
	}

	/** Bumped whenever the rule set changes, so resolved policies can memoize against it. */
	generation(): number {
		return this.#generation;
	}

	/** Registers a plugin rule and returns its unregister function. */
	registerPluginRule(pluginId: string, rule: PolicyRuleInput): () => void {
		const prefix = `plugin.${pluginId}.`;
		if (!rule.key.startsWith(prefix) || rule.key.length === prefix.length)
			throw invalidRule("profile_policy.rule_key_outside_namespace", `Plugin rules must start with ${prefix}`, rule.key);
		if (this.#rules.has(rule.key)) throw invalidRule("profile_policy.rule_duplicate", "Profile policy rule is already defined", rule.key);
		if (rule.validate(rule.default) === null)
			throw invalidRule("profile_policy.rule_invalid_default", "Profile policy rule default does not pass its own validation", rule.key);

		this.#rules.set(rule.key, { ...rule, source: pluginId });
		this.#generation += 1;

		return () => {
			if (this.#rules.get(rule.key)?.source === pluginId) {
				this.#rules.delete(rule.key);
				this.#generation += 1;
			}
		};
	}

	unregisterSource(source: string): void {
		if (source === CORE_SOURCE) return;
		let removed = false;
		for (const [key, rule] of this.#rules) {
			if (rule.source === source) {
				this.#rules.delete(key);
				removed = true;
			}
		}
		if (removed) this.#generation += 1;
	}

	/**
	 * Applies a patch to stored values: `null` drops a key back to its default.
	 * Unknown keys and invalid values are refused, so a typo is never stored
	 * silently; keys of currently missing plugin rules already stored are kept.
	 */
	applyPatch(stored: Readonly<Record<string, unknown>>, patch: Readonly<Record<string, unknown>>): Record<string, ProfilePolicyRuleValue> {
		const next = new Map(Object.entries(toStoredRules(stored)));
		for (const [key, value] of Object.entries(patch)) {
			if (value === null) {
				next.delete(key);
				continue;
			}
			const rule = this.#rules.get(key);
			if (!rule) throw invalidRule("profile_policy.rule_unknown", `Unknown profile policy rule: ${key}`, key);
			const normalized = rule.validate(value);
			if (normalized === null) throw invalidRule("profile_policy.rule_invalid", `Invalid value for profile policy rule: ${key}`, key);
			next.set(key, normalized);
		}

		return Object.fromEntries(next);
	}

	/** Every defined rule with its stored value when valid, otherwise its default. */
	resolve(stored: Readonly<Record<string, unknown>> | null | undefined): Record<string, ProfilePolicyRuleValue> {
		const effective: Record<string, ProfilePolicyRuleValue> = {};
		for (const rule of this.#rules.values()) {
			const raw = stored?.[rule.key];
			effective[rule.key] = (raw === undefined ? null : rule.validate(raw)) ?? rule.default;
		}

		return effective;
	}
}

export const profilePolicyRuleRegistry = new ProfilePolicyRuleRegistry();

function isRuleValue(value: unknown): value is ProfilePolicyRuleValue {
	if (typeof value === "boolean" || typeof value === "string") return true;
	if (typeof value === "number") return Number.isFinite(value);

	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** The stored JSON narrowed to rule values; anything else (a hand-edited row) is dropped, never trusted. */
export function toStoredRules(stored: Readonly<Record<string, unknown>> | null | undefined): Record<string, ProfilePolicyRuleValue> {
	return Object.fromEntries(
		Object.entries(stored ?? {}).filter((entry): entry is [string, ProfilePolicyRuleValue] => isRuleValue(entry[1])),
	);
}

export function toPublicDefinition(rule: PolicyRuleDefinition): ProfilePolicyRuleDefinition {
	return {
		key: rule.key,
		type: rule.type,
		default: Array.isArray(rule.default) ? [...rule.default] : rule.default,
		source: rule.source,
		...(rule.options ? { options: [...rule.options] } : {}),
		...(rule.min === undefined ? {} : { min: rule.min }),
		...(rule.max === undefined ? {} : { max: rule.max }),
		...(rule.unit ? { unit: rule.unit } : {}),
		...(rule.dependsOn ? { dependsOn: rule.dependsOn } : {}),
		...(rule.label ? { label: rule.label } : {}),
		...(rule.description ? { description: rule.description } : {}),
	};
}
