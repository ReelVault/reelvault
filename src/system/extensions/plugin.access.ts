import type { PluginAccessContext, PluginAccessDenial, PluginAccessPolicy } from "@reelvault/sdk/plugin";
import { serverConfig } from "@/config/server/server.config";
import { withTimeoutIfThenable } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

class PluginAccessBus {
	readonly serviceName = "PluginAccessBus";
	readonly logger = createLogger("PluginAccessBus");

	private readonly policiesByPlugin = new Map<string, Map<string, PluginAccessPolicy>>();

	register(pluginId: string, policy: PluginAccessPolicy): () => void {
		if (!policy.id.trim())
			throw new DomainError("validation", "Plugin access policy id is required", { code: "plugin.access_policy_id_required" });

		const policies = this.policiesByPlugin.get(pluginId) ?? new Map<string, PluginAccessPolicy>();
		if (policies.has(policy.id))
			throw new DomainError("conflict", `Plugin access policy ${policy.id} is already registered`, {
				code: "plugin.access_policy_duplicate",
				params: { policy: policy.id },
			});

		policies.set(policy.id, policy);
		this.policiesByPlugin.set(pluginId, policies);

		return () => this.unregister(pluginId, policy.id);
	}

	/** Runs every registered policy against `context` and returns the first denial, if any. */
	async check(context: PluginAccessContext): Promise<PluginAccessDenial | undefined> {
		if (this.policiesByPlugin.size === 0) return undefined;

		const frozenContext = Object.freeze({ ...context });

		for (const [pluginId, policies] of this.policiesByPlugin) {
			for (const policy of policies.values()) {
				const denial = await this.runPolicy(pluginId, policy, frozenContext);
				if (denial) return denial;
			}
		}

		return undefined;
	}

	offPlugin(pluginId: string): void {
		this.policiesByPlugin.delete(pluginId);
	}

	/** Policy ids this plugin registered, in registration order; no policy object is exposed. */
	listPolicyIds(pluginId: string): string[] {
		const policies = this.policiesByPlugin.get(pluginId);

		return policies === undefined ? [] : [...policies.keys()];
	}

	private async runPolicy(
		pluginId: string,
		policy: PluginAccessPolicy,
		context: PluginAccessContext,
	): Promise<PluginAccessDenial | undefined> {
		try {
			return await withTimeoutIfThenable(
				policy.beforeAccess(context),
				serverConfig.plugins.runtime.accessPolicyTimeoutMs,
				"Plugin access policy",
			);
		} catch (error) {
			this.logger.error("Plugin access policy failed", error, { pluginId, policyId: policy.id });

			return {
				allowed: false,
				code: "PLUGIN_ACCESS_UNAVAILABLE",
				message: "Access could not be verified",
			};
		}
	}

	private unregister(pluginId: string, policyId: string): void {
		const policies = this.policiesByPlugin.get(pluginId);
		if (!policies) return;

		policies.delete(policyId);
		if (policies.size === 0) this.policiesByPlugin.delete(pluginId);
	}
}

export const pluginAccessBus = new PluginAccessBus();
