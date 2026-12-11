import { DomainError } from "@/utils/errors/domain.errors";

export type PluginWriteCapability = "metadataWrite" | "mediaWrite";

/**
 * The live write slots of loaded plugins. A plugin may keep a reference to its
 * host object after being disabled; every write still checks this registry so a
 * disabled or unloaded plugin fails closed instead of writing through the
 * retained object.
 */
class PluginWriteBus {
	private readonly byPlugin = new Map<string, Set<PluginWriteCapability>>();

	register(pluginId: string, capabilities: readonly PluginWriteCapability[]): () => void {
		const live = new Set(capabilities);
		const previous = this.byPlugin.get(pluginId);
		if (previous) for (const capability of previous) live.add(capability);
		this.byPlugin.set(pluginId, live);

		return () => {
			if (this.byPlugin.get(pluginId) === live) this.byPlugin.delete(pluginId);
		};
	}

	offPlugin(pluginId: string): void {
		this.byPlugin.delete(pluginId);
	}

	assertActive(pluginId: string, capability: PluginWriteCapability): void {
		if (this.byPlugin.get(pluginId)?.has(capability)) return;

		throw new DomainError("forbidden", `Plugin ${capability} is not available`, {
			code: "plugin.write_unavailable",
			params: { plugin: pluginId, capability },
		});
	}
}

export const pluginWriteBus = new PluginWriteBus();
