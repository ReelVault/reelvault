import type { PluginAccessContext, PluginAccessDenial, PluginAccessPolicy } from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import { runWithoutPluginRequestContext } from "@/plugins/lifecycle/host/plugin-request-context.store";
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

	/** Whether any policy is registered; callers can skip building contexts that only feed the bus. */
	hasPolicies(): boolean {
		return this.policiesByPlugin.size > 0;
	}

	/** Runs every registered policy against `context` and returns the first denial, if any. */
	async check(context: PluginAccessContext): Promise<PluginAccessDenial | undefined> {
		if (!this.hasPolicies()) return undefined;

		const frozenContext = Object.freeze({ ...context });

		for (const [pluginId, policies] of this.policiesByPlugin) {
			for (const policy of policies.values()) {
				let denial: PluginAccessDenial | undefined;
				try {
					// withTimeoutIfThenable returns a Promise only for a thenable handler
					// result; a sync handler's denial can be used without suspending.
					// A policy is not the caller's plugin route: it runs without that
					// route's request context, like event and hook handlers.
					const result = withTimeoutIfThenable(
						runWithoutPluginRequestContext(() => policy.beforeAccess(frozenContext)),
						serverConfig.plugins.runtime.accessPolicyTimeoutMs,
						"Plugin access policy",
					);
					if (result instanceof Promise) denial = await result;
					else denial = result;
				} catch (error) {
					this.logger.error("Plugin access policy failed", error, { pluginId, policyId: policy.id });

					return {
						allowed: false,
						code: "PLUGIN_ACCESS_UNAVAILABLE",
						message: "Access could not be verified",
					};
				}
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

	private unregister(pluginId: string, policyId: string): void {
		const policies = this.policiesByPlugin.get(pluginId);
		if (!policies) return;

		policies.delete(policyId);
		if (policies.size === 0) this.policiesByPlugin.delete(pluginId);
	}
}

export const pluginAccessBus = new PluginAccessBus();
