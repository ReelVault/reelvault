import type { EffectiveProfilePolicy } from "@reelvault/sdk/common";
import type { PluginPolicyRuleInput } from "@reelvault/sdk/plugin";

import { currentPluginRequestContext } from "@/plugins/lifecycle/host/plugin-request-context.store";
import { profilePolicyRuleRegistry, ruleFromPluginInput } from "@/services/users/profiles/profile-policy-rules.registry";
import { resolveProfilePolicy, toEffectiveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { DomainError } from "@/utils/errors/domain.errors";

/** Local keys follow the same shape as the segments of a full rule key. */
const LOCAL_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9-]*(\.[a-zA-Z0-9-]+)*$/;

/**
 * The profile a plugin may read. A plugin request is bound to one profile, and
 * asking for another — or for any profile through a public route — is refused.
 * A job, scheduled task or other background call has no request: it is trusted
 * plugin code acting for the profile it names, which is how an enforcer reaches
 * the profile its job targets.
 */
function scopedProfileId(requested: string): string {
	const context = currentPluginRequestContext();
	if (!context) return requested;

	if (context.isPublic || !context.user.id || !context.profileId) {
		throw new DomainError("forbidden", "Plugin profile policy requires a profile-bound request", {
			code: "plugin.profile_policy_context_required",
		});
	}

	if (requested !== context.profileId) {
		throw new DomainError("forbidden", "Plugin profile policy profile differs from the request profile", {
			code: "plugin.profile_policy_profile_forbidden",
		});
	}

	return requested;
}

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
		const scopedId = scopedProfileId(profileId);

		return toEffectiveProfilePolicy(await resolveProfilePolicy(scopedId));
	},
};
