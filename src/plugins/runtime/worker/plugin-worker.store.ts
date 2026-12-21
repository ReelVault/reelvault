import { AsyncLocalStorage } from "node:async_hooks";

import {
	currentPluginRequestContext,
	type PluginRequestContext,
	runWithPluginRequestContext,
} from "@/plugins/lifecycle/host/plugin-request-context.store";

/**
 * Carries the plugin request context across the worker boundary.
 *
 * The context is an AsyncLocalStorage value of the main thread: plugin route
 * code enters it before the handler runs. Worker-hosted handlers run in the
 * worker, so the main thread captures the context under an id when it sends a
 * callback, the worker echoes that id on every host call the handler makes,
 * and the adapter restores the context around the real host method. The
 * history and profile-policy capabilities then read the same ALS value they
 * read in process.
 */

/** The callback a bridged call belongs to, restored in the worker while it runs. */
export interface PluginWorkerCallbackScope {
	callbackId: number;
	contextId?: number | undefined;
	controller: AbortController;
}

const callbackScopeStore = new AsyncLocalStorage<PluginWorkerCallbackScope>();

export function runInPluginWorkerCallbackScope<T>(scope: PluginWorkerCallbackScope, run: () => T): T {
	return callbackScopeStore.run(scope, run);
}

export function currentPluginWorkerCallbackScope(): PluginWorkerCallbackScope | undefined {
	return callbackScopeStore.getStore();
}

/**
 * Captured request contexts by id, owned by the main thread. `capture` reads
 * the caller's ALS synchronously, `run` restores it around a host call, and
 * `release` drops it when the callback settles: a context outlives neither its
 * callback nor an aborted one.
 */
export class PluginWorkerRequestContexts {
	private readonly contexts = new Map<number, PluginRequestContext>();
	private nextId = 1;

	capture(): number | undefined {
		const context = currentPluginRequestContext();
		if (!context) return undefined;

		const id = this.nextId;
		this.nextId += 1;
		this.contexts.set(id, context);

		return id;
	}

	release(id: number | undefined): void {
		if (id === undefined) return;

		this.contexts.delete(id);
	}

	/** Runs `run` under the captured context, or plainly when the callback had none. */
	run<T>(id: number | undefined, run: () => T): T {
		const context = id === undefined ? undefined : this.contexts.get(id);

		return context ? runWithPluginRequestContext(context, run) : run();
	}
}
