import {
	createPluginEventPayload,
	type PluginEventHandler,
	type PluginEventInput,
	type PluginEventName,
	type PluginEventPayload,
} from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { pluginHandlerLimiter } from "@/plugins/lifecycle/host/plugin-handler.limiter";
import { runWithoutPluginRequestContext } from "@/plugins/lifecycle/host/plugin-request-context.store";
import { detach, withTimeoutIfThenable } from "@/utils/async/promise.utils";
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
		await this.dispatch(event, table.all(), payload);
	}

	/**
	 * Runs the handlers in registration order. A synchronous handler runs
	 * inline: no pool worker and no promise. A handler that returns a thenable
	 * joins the per-dispatch pool (the previous io bound) and the process-wide
	 * handler budget, which caps in-flight bodies across detached dispatches.
	 *
	 * Invariant: a handler never awaits an emission (or any nested dispatch).
	 * It holds its budget slot until it settles, so if every slot is held by a
	 * handler waiting on a nested acquire, the bus deadlocks with no progress.
	 * A handler that reacts to another event publishes it detached (`publish`)
	 * instead of awaiting `emit`.
	 */
	private async dispatch<TEvent extends PluginEventName>(
		event: TEvent,
		handlers: ErasedPluginHandler[],
		payload: PluginEventPayload<TEvent>,
	): Promise<void> {
		const concurrency = systemResourcesService.getIoConcurrency();
		const inFlight = new Set<Promise<void>>();

		for (const handler of handlers) {
			const waiting = pluginHandlerLimiter.acquire(concurrency);
			const outcome = waiting ? this.runHandlerAfterSlot(waiting, event, handler, payload) : this.invokeHandler(event, handler, payload);
			if (outcome) {
				inFlight.add(outcome);
				detach(this.releaseWhenSettled(outcome, inFlight));
			}
			if (inFlight.size >= concurrency) await Promise.race(inFlight);
		}

		await Promise.all(inFlight);
	}

	/** Drops a settled handler from the set; the handler's own failure was already logged. */
	private async releaseWhenSettled(outcome: Promise<void>, inFlight: Set<Promise<void>>): Promise<void> {
		try {
			await outcome;
		} finally {
			inFlight.delete(outcome);
		}
	}

	private async runHandlerAfterSlot<TEvent extends PluginEventName>(
		waiting: Promise<void>,
		event: TEvent,
		handler: ErasedPluginHandler,
		payload: PluginEventPayload<TEvent>,
	): Promise<void> {
		// awaits: sequential -- the handler may not enter before it holds a budget slot.
		await waiting;
		await this.invokeHandler(event, handler, payload);
	}

	private invokeHandler<TEvent extends PluginEventName>(
		event: TEvent,
		handler: ErasedPluginHandler,
		payload: PluginEventPayload<TEvent>,
	): Promise<void> | undefined {
		try {
			// ErasedPluginHandler accepts `never`, so dispatch goes through the
			// untyped apply channel and is re-boxed as unknown before awaiting.
			// Handlers run without the publisher's plugin request context: an event
			// handler is not the publishing plugin's route, and its detached
			// continuations must not keep reading that route's request-bound
			// capabilities.
			const applied: unknown = runWithoutPluginRequestContext(() => {
				const returned: unknown = Reflect.apply(handler, undefined, [payload]);

				return returned;
			});
			const outcome = withTimeoutIfThenable(applied, this.timeoutMs, `Plugin event ${event}`);
			// A synchronous handler is already done: no promise was created, so
			// the slot goes back immediately and the caller stays on the direct path.
			if (!(outcome instanceof Promise)) {
				pluginHandlerLimiter.release();

				return undefined;
			}

			return this.settleHandler(event, outcome);
		} catch (error) {
			pluginHandlerLimiter.release();
			this.logger.error(`Plugin event handler failed: ${event}`, error);

			return undefined;
		}
	}

	/** Waits out one thenable handler, then frees its budget slot; failures stay isolated to it. */
	private async settleHandler(event: PluginEventName, outcome: Promise<unknown>): Promise<void> {
		try {
			await outcome;
		} catch (error) {
			this.logger.error(`Plugin event handler failed: ${event}`, error);
		} finally {
			pluginHandlerLimiter.release();
		}
	}
}

export const pluginEventBus = new PluginEventBus();
