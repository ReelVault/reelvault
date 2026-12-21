import type { PluginPlaybackAuthorizationContext, PluginPlaybackAuthorizationResult } from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import { runWithoutPluginRequestContext } from "@/plugins/lifecycle/host/plugin-request-context.store";
import { withTimeoutIfThenable } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

/**
 * The bus-facing erased shape: a host delegate may settle synchronously with a
 * plain result instead of a promise, so `withTimeoutIfThenable` can skip the
 * timer race for it. Every SDK-typed authorizer is assignable to this shape.
 */
export interface ErasedPluginPlaybackAuthorization {
	authorize(context: PluginPlaybackAuthorizationContext): PluginPlaybackAuthorizationResult | Promise<PluginPlaybackAuthorizationResult>;
	terminate(sessionId: string, reason?: string): Promise<boolean>;
}

/**
 * Runs the `playbackAuthorize` capability of every plugin that declared it,
 * before core reserves a stream slot. A denial stops session creation; a plugin
 * that fails or times out is treated as a denial so a broken authorizer cannot
 * silently open playback.
 *
 * The registered object is the host's stable delegate, not the slot a plugin
 * mutates: it resolves the plugin's current `authorize` on every call, so a
 * replacement after setup is honored and still passes the capability gate.
 */
class PluginPlaybackBus {
	readonly serviceName = "PluginPlaybackBus";
	readonly logger = createLogger("PluginPlaybackBus");

	private readonly authorizers = new Map<string, ErasedPluginPlaybackAuthorization>();

	register(pluginId: string, authorization: ErasedPluginPlaybackAuthorization): () => void {
		this.authorizers.set(pluginId, authorization);

		return () => this.offPlugin(pluginId);
	}

	offPlugin(pluginId: string): void {
		this.authorizers.delete(pluginId);
	}

	async authorize(context: PluginPlaybackAuthorizationContext): Promise<void> {
		if (this.authorizers.size === 0) return;

		for (const [pluginId, authorization] of this.authorizers) {
			const result = await this.run(pluginId, authorization, context);
			if (result.allowed) continue;

			throw new DomainError("forbidden", "Playback denied by a plugin", {
				code: "stream.plugin_denied",
				params: { pluginId, reason: result.code ?? "denied" },
			});
		}
	}

	private async run(
		pluginId: string,
		authorization: ErasedPluginPlaybackAuthorization,
		context: PluginPlaybackAuthorizationContext,
	): Promise<{ allowed: boolean; code?: string | undefined }> {
		try {
			// An authorizer is not the caller's plugin route: it runs without that
			// route's request context, like event and hook handlers.
			return await withTimeoutIfThenable(
				runWithoutPluginRequestContext(() => authorization.authorize(structuredClone(context))),
				serverConfig.plugins.runtime.accessPolicyTimeoutMs,
				`Plugin playback authorization ${pluginId}`,
			);
		} catch (error) {
			this.logger.error("Plugin playback authorization failed", error, { pluginId });

			return { allowed: false, code: "PLUGIN_AUTHORIZE_UNAVAILABLE" };
		}
	}
}

export const pluginPlaybackBus = new PluginPlaybackBus();
