/**
 * A named group of per-plugin handlers of one kind (one hook type, or one event
 * type on the event bus). Plugins own sets of handlers so unregistering a
 * plugin can drop all of its handlers at once; iteration order is plugin
 * insertion order, then handler registration order within a plugin.
 */
export class PluginHandlerTable<THandler> {
	private readonly handlersByPlugin = new Map<string, Set<THandler>>();

	get size(): number {
		return this.handlersByPlugin.size;
	}

	/** Whether this plugin still owns at least one handler; the handlers themselves stay private. */
	has(pluginId: string): boolean {
		const handlers = this.handlersByPlugin.get(pluginId);

		return handlers !== undefined && handlers.size > 0;
	}

	register(pluginId: string, handler: THandler): () => void {
		const handlers = this.handlersByPlugin.get(pluginId) ?? new Set<THandler>();
		handlers.add(handler);
		this.handlersByPlugin.set(pluginId, handlers);

		return () => this.remove(pluginId, handler);
	}

	remove(pluginId: string, handler: THandler): void {
		const handlers = this.handlersByPlugin.get(pluginId);
		if (!handlers) return;

		handlers.delete(handler);
		if (handlers.size === 0) this.handlersByPlugin.delete(pluginId);
	}

	/** Iterates each plugin's handlers in plugin insertion order, without materializing handler entries. */
	byPlugin(): Iterable<[string, ReadonlySet<THandler>]> {
		return this.handlersByPlugin;
	}

	all(): THandler[] {
		const handlers: THandler[] = [];
		for (const set of this.handlersByPlugin.values()) {
			for (const handler of set) handlers.push(handler);
		}

		return handlers;
	}

	entries(): Array<{ pluginId: string; handler: THandler }> {
		const entries: Array<{ pluginId: string; handler: THandler }> = [];
		for (const [pluginId, set] of this.handlersByPlugin) {
			for (const handler of set) entries.push({ pluginId, handler });
		}

		return entries;
	}
}
