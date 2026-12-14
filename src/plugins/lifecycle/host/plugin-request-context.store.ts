import { AsyncLocalStorage } from "node:async_hooks";

/** The caller a plugin route is acting for. Set only around the plugin's route handler. */
export interface PluginRequestContext {
	pluginId: string;
	user: { id: string; role: string; profileId?: string | undefined };
	profileId?: string | undefined;
	isPublic: boolean;
}

const pluginRequestContextStore = new AsyncLocalStorage<PluginRequestContext>();

export function currentPluginRequestContext(): PluginRequestContext | undefined {
	return pluginRequestContextStore.getStore();
}

export function runWithPluginRequestContext<T>(context: PluginRequestContext, run: () => T): T {
	return pluginRequestContextStore.run(context, run);
}
