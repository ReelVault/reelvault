import { createPluginEventPayload, type PluginEventHandler, type PluginEventInput, type PluginEventName } from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { runWithoutPluginRequestContext } from "@/plugins/lifecycle/host/plugin-request-context.store";
import { detach, mapConcurrent, withTimeoutIfThenable } from "@/utils/async/promise.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { PluginHandlerTable } from "./plugin-handler.registry";

/** Contravariant erase: every typed event handler is assignable to this bus-facing shape. */
export type ErasedPluginHandler = (payload: never) => void | Promise<void>;

export class PluginEventBus {
	readonly serviceName = "PluginEventBus";
	readonly logger = createLogger("PluginEventBus");

	private readonly handlersByEvent = new Map<PluginEventName, PluginHandlerTable<ErasedPluginHandler>>();
	private readonly timeoutMs: number;

	constructor(timeoutMs = serverConfig.plugins.runtime.hookTimeoutMs) {
		this.timeoutMs = timeoutMs;
	}

	on<TEvent extends PluginEventName>(pluginId: string, event: TEvent, handler: PluginEventHandler<TEvent>): () => void;
	on(pluginId: string, event: PluginEventName, handler: ErasedPluginHandler): () => void;
	on(pluginId: string, event: PluginEventName, handler: PluginEventHandler<PluginEventName> | ErasedPluginHandler): () => void {
		let handlers = this.handlersByEvent.get(event);
		if (!handlers) {
			handlers = new PluginHandlerTable<ErasedPluginHandler>();
			this.handlersByEvent.set(event, handlers);
		}
		handlers.register(pluginId, handler);

		return () => this.off(pluginId, event, handler);
	}

	off<TEvent extends PluginEventName>(pluginId: string, event: TEvent, handler: PluginEventHandler<TEvent>): void;
	off(pluginId: string, event: PluginEventName, handler: ErasedPluginHandler): void;
	off(pluginId: string, event: PluginEventName, handler: PluginEventHandler<PluginEventName> | ErasedPluginHandler): void {
		const handlers = this.handlersByEvent.get(event);
		if (!handlers) return;

		handlers.remove(pluginId, handler);
		if (handlers.size === 0) this.handlersByEvent.delete(event);
	}

	/** Whether any plugin subscribes to `event`; callers can skip work whose only purpose is feeding the bus. */
	hasSubscribers(event: PluginEventName): boolean {
		const table = this.handlersByEvent.get(event);

		return table !== undefined && table.size > 0;
	}

	/** Event names this plugin subscribed to, deduplicated and sorted; no handler is exposed. */
	listEventNames(pluginId: string): PluginEventName[] {
		const names: PluginEventName[] = [];
		for (const [event, handlers] of this.handlersByEvent) {
			if (handlers.has(pluginId)) names.push(event);
		}

		return names.toSorted((left, right) => left.localeCompare(right));
	}

	/** Fire-and-forget publish; failures are logged rather than surfaced to the caller. */
	publish<TEvent extends PluginEventName>(event: TEvent, payload: PluginEventInput<TEvent>): void {
		// No subscriber (the common case) — skip the promise allocation entirely.
		const table = this.handlersByEvent.get(event);
		if (!table || table.size === 0) return;

		detach(this.emitLogged(event, payload));
	}

	private async emitLogged<TEvent extends PluginEventName>(event: TEvent, input: PluginEventInput<TEvent>): Promise<void> {
		try {
			await this.emit(event, input);
		} catch (error) {
			this.logger.error(`Plugin event bus failed to publish: ${event}`, error);
		}
	}

	async emit<TEvent extends PluginEventName>(event: TEvent, input: PluginEventInput<TEvent>): Promise<void> {
		const table = this.handlersByEvent.get(event);
		// No subscriber (the common case) — do not build the envelope for nobody.
		if (!table || table.size === 0) return;

		const payload = createPluginEventPayload(input);
		const handlers = table.all();
		const [soleHandler] = handlers;
		if (handlers.length === 1 && soleHandler !== undefined) {
			try {
				// Same erased dispatch and time-box as the pool path below. Handlers run
				// without the publisher's plugin request context: an event handler is
				// not the publishing plugin's route, and its detached continuations
				// must not keep reading that route's request-bound capabilities.
				const run: unknown = runWithoutPluginRequestContext(() => {
					const applied: unknown = Reflect.apply(soleHandler, undefined, [payload]);

					return applied;
				});
				await withTimeoutIfThenable(run, this.timeoutMs, `Plugin event ${event}`);
			} catch (error) {
				this.logger.error(`Plugin event handler failed: ${event}`, error);
			}
			return;
		}
		// Time-box each handler: a hung plugin must not stall core event emission.
		const results = await mapConcurrent(handlers, systemResourcesService.getIoConcurrency(), async (handler) => {
			try {
				// ErasedPluginHandler accepts `never`, so dispatch goes through the
				// untyped apply channel and is re-boxed as unknown before awaiting.
				// Like the sole-handler path: no plugin request context inside handlers.
				const run: unknown = runWithoutPluginRequestContext(() => {
					const applied: unknown = Reflect.apply(handler, undefined, [payload]);

					return applied;
				});
				await withTimeoutIfThenable(run, this.timeoutMs, `Plugin event ${event}`);

				return { status: "fulfilled" as const, value: undefined };
			} catch (error) {
				return { status: "rejected" as const, reason: error };
			}
		});

		for (const result of results) {
			if (result.status === "rejected") this.logger.error(`Plugin event handler failed: ${event}`, result.reason);
		}
	}
}

export const pluginEventBus = new PluginEventBus();
