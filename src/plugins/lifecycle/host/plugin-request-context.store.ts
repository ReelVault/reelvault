import { AsyncLocalStorage } from "node:async_hooks";

/** The caller a plugin route is acting for. Set only around the plugin's route handler. */
export interface PluginRequestContext {
	pluginId: string;
	user: {
		id: string;
		role: string;
		name?: string | undefined;
		profileId?: string | undefined;
		profileName?: string | undefined;
	};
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

/**
 * Runs `run` with no plugin request context. Plugin handlers invoked through
 * the buses (events, hooks, access policies, playback authorizers, operation
 * contributions, auth providers) are not the calling plugin's HTTP route, so
 * they must not inherit the caller's route context — continuations they start
 * (including detached ones that outlive the route) would otherwise keep
 * reading request-bound capabilities such as watch history.
 */
export function runWithoutPluginRequestContext<T>(run: () => T): T {
	return pluginRequestContextStore.exit(run);
}
