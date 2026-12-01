import type { EffectiveProfilePolicy } from "@reelvault/sdk/common";
import type { PluginPolicyRuleInput } from "@reelvault/sdk/plugin";
import { resolveProfilePolicy, toEffectiveProfilePolicy } from "@/services/users/profile-policy.service";
import { profilePolicyRuleRegistry, ruleFromPluginInput } from "@/services/users/profile-policy-rules.registry";

/** Local keys follow the same shape as the segments of a full rule key. */
const LOCAL_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9-]*(\.[a-zA-Z0-9-]+)*$/;

/**
 * The `profilePolicy` capability: plugin rules join the administrator's policy
 * editor under `plugin.<pluginId>.`, and a plugin reads a profile's effective
 * rules through the same resolver core uses.
 */
export const pluginProfilePoliciesService = {
	/** Registers the rule and returns its full key with the function that removes it. */
	defineRule(pluginId: string, input: PluginPolicyRuleInput): { key: string; unregister: () => void } {
		const key = LOCAL_KEY_PATTERN.test(input.key) ? `plugin.${pluginId}.${input.key}` : `plugin.${pluginId}.`;
		const unregister = profilePolicyRuleRegistry.registerPluginRule(pluginId, ruleFromPluginInput(key, input));

		return { key, unregister };
	},

	async getForProfile(profileId: string): Promise<EffectiveProfilePolicy> {
		return toEffectiveProfilePolicy(await resolveProfilePolicy(profileId));
	},
};
