import { AsyncLocalStorage } from "node:async_hooks";

import { PLUGIN_MAX_OPERATION_HANDLERS_PER_PHASE } from "@reelvault/sdk/common";
import {
	PLUGIN_OPERATION_PHASES,
	type PluginAfterHandler,
	type PluginAroundHandler,
	type PluginBeforeHandler,
	type PluginOperationId,
	type PluginOperationInput,
	type PluginOperationOutput,
	type PluginOperationPhase,
	PluginOperationRejection,
} from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import { runWithoutPluginRequestContext } from "@/plugins/lifecycle/host/plugin-request-context.store";
import { withTimeoutIfThenable } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

import { deepFreeze } from "./plugin.object.utils";
import {
	PluginOperationReliability,
	type PluginOperationReliabilityOptions,
	type PluginOperationStats,
} from "./plugin.operation-reliability";

/** One phase's registration, typed against the SDK handler for that phase. */
export type PluginOperationRegistration<TId extends PluginOperationId> = {
	pluginId: string;
	id: TId;
	priority?: number | undefined;
} & (
	| { phase: "before"; handler: PluginBeforeHandler<TId> }
	| { phase: "after"; handler: PluginAfterHandler<TId> }
	| { phase: "around"; handler: PluginAroundHandler<TId> }
);

interface ContributionBase {
	pluginId: string;
	priority: number;
}

type BeforeContribution<TId extends PluginOperationId> = ContributionBase & {
	run: (
		input: Readonly<PluginOperationInput<TId>>,
	) => PluginOperationInput<TId> | undefined | Promise<PluginOperationInput<TId> | undefined>;
};

type AfterContribution<TId extends PluginOperationId> = ContributionBase & {
	run: (
		input: Readonly<PluginOperationInput<TId>>,
		output: Readonly<PluginOperationOutput<TId>>,
	) => PluginOperationOutput<TId> | undefined | Promise<PluginOperationOutput<TId> | undefined>;
};

type AroundContribution<TId extends PluginOperationId> = ContributionBase & {
	run: (
		input: Readonly<PluginOperationInput<TId>>,
		next: () => Promise<PluginOperationOutput<TId>>,
	) => PluginOperationOutput<TId> | Promise<PluginOperationOutput<TId>>;
};

type Contribution<TId extends PluginOperationId> = BeforeContribution<TId> | AfterContribution<TId> | AroundContribution<TId>;

/**
 * The before chain's result plus, when the chain echoed its frozen source
 * (`input === frozenEcho`), that frozen clone for the after phase to reuse
 * instead of cloning the same value again. `undefined` on any transform, so
 * the after phase keeps cloning the transformed input as before.
 */
interface BeforeResult<TId extends PluginOperationId> {
	input: PluginOperationInput<TId>;
	frozenEcho: Readonly<PluginOperationInput<TId>> | undefined;
}

interface OperationHandlers<TId extends PluginOperationId> {
	before: Array<BeforeContribution<TId>>;
	around: Array<AroundContribution<TId>>;
	after: Array<AfterContribution<TId>>;
}

type OperationTables = { [TId in PluginOperationId]: OperationHandlers<TId> };

/**
 * Runs the typed operation chain: `before` transforms the input, `around`
 * wraps execution, and `after` transforms the final value in reverse order.
 * A rejection is a forbidden `plugin.operation_rejected` error; any other
 * handler failure or timeout is logged and skipped so one plugin cannot stop
 * the operation. Repeated failures open a circuit for that plugin/operation:
 * its contributions are then skipped until a bounded recovery probe succeeds.
 * Call sites use `has`/`hasPhase` to stay allocation-free when no plugin
 * registered for the operation.
 */
export class PluginOperationBus {
	readonly serviceName = "PluginOperationBus";
	readonly logger = createLogger("PluginOperationBus");

	private readonly tables: Partial<OperationTables> = {};
	/**
	 * Operation ids active in the current async call chain. A nested `run` of an
	 * operation already on the chain is a re-entry bug; the same operation
	 * started by another request runs in its own chain and is not.
	 */
	private readonly runningChain = new AsyncLocalStorage<ReadonlySet<PluginOperationId>>();
	private readonly reliability: PluginOperationReliability;
	private readonly timeoutMs: number;
	private readonly phases: Readonly<Record<PluginOperationId, readonly PluginOperationPhase[]>>;

	constructor(
		timeoutMs = serverConfig.plugins.runtime.hookTimeoutMs,
		phases: Readonly<Record<PluginOperationId, readonly PluginOperationPhase[]>> = PLUGIN_OPERATION_PHASES,
		reliability: PluginOperationReliabilityOptions = {},
	) {
		this.timeoutMs = timeoutMs;
		this.phases = phases;
		this.reliability = new PluginOperationReliability(this.logger, reliability);
	}

	register<TId extends PluginOperationId>(registration: PluginOperationRegistration<TId>): () => void {
		const { id, phase } = registration;
		if (!(this.isPluginOperationId(id) && this.phases[id].includes(phase))) {
			throw new DomainError("validation", `Operation ${id} does not expose the ${phase} phase`, {
				code: "plugin.operation_phase_unsupported",
				params: { operation: id, phase },
			});
		}

		const handlers = this.table(id);
		if (registration.phase === "before") {
			const contribution = this.beforeContribution(id, registration.pluginId, registration.handler, registration.priority);
			return this.insert(id, phase, contribution, handlers.before);
		}
		if (registration.phase === "after") {
			const contribution = this.afterContribution(id, registration.pluginId, registration.handler, registration.priority);
			return this.insert(id, phase, contribution, handlers.after);
		}

		const contribution = this.aroundContribution(id, registration.pluginId, registration.handler, registration.priority);
		return this.insert(id, phase, contribution, handlers.around);
	}

	offPlugin(pluginId: string): void {
		for (const handlers of Object.values(this.tables)) {
			this.dropPlugin(handlers.before, pluginId);
			this.dropPlugin(handlers.around, pluginId);
			this.dropPlugin(handlers.after, pluginId);
		}
		this.reliability.clearPlugin(pluginId);
	}

	has(id: PluginOperationId): boolean {
		if (!this.isPluginOperationId(id)) return false;
		const handlers = this.tables[id];
		return handlers !== undefined && this.count(handlers) > 0;
	}

	hasPhase(id: PluginOperationId, phase: PluginOperationPhase): boolean {
		if (!this.isPluginOperationId(id)) return false;
		const handlers = this.tables[id];
		if (!handlers) return false;

		const byPhase: Record<PluginOperationPhase, readonly unknown[]> = {
			before: handlers.before,
			around: handlers.around,
			after: handlers.after,
		};

		return byPhase[phase].length > 0;
	}

	/** Snapshot of tracked failures and circuits for the admin inspector. */
	getStats(): PluginOperationStats[] {
		return this.reliability.getStats();
	}

	/** Clears the circuit and its failure history; omit the operation to reset all of a plugin's operations. */
	resetCircuit(pluginId: string, operation?: PluginOperationId): void {
		this.reliability.reset(pluginId, operation);
	}

	async run<TId extends PluginOperationId>(
		id: TId,
		input: PluginOperationInput<TId>,
		execute: (input: PluginOperationInput<TId>) => Promise<PluginOperationOutput<TId>>,
	): Promise<PluginOperationOutput<TId>> {
		// table() refuses an id outside the catalog before execute runs, so an
		// untyped caller bug surfaces as the catalogued refusal instead of a
		// raw TypeError — or core running unintercepted. A catalogued id with
		// no handlers still runs execute directly below.
		const handlers = this.table(id);
		if (this.count(handlers) === 0) return await execute(input);

		const running = this.runningChain.getStore() ?? new Set<PluginOperationId>();
		if (running.has(id)) {
			throw new DomainError("conflict", `Operation ${id} is already running`, {
				code: "plugin.operation_reentrant",
				params: { operation: id },
			});
		}

		return await this.runningChain.run(new Set<PluginOperationId>([...running, id]), async () => {
			const before = await this.runBefore(id, handlers, input);
			const result = await this.runAround(id, handlers, before.input, execute);

			return await this.runAfter(id, handlers, before.input, result, before.frozenEcho);
		});
	}

	// An untyped caller can hand over an id outside the catalog — including
	// inherited names (`__proto__`, `constructor`, `toString`) that a plain
	// index would resolve to prototype members — so membership is an
	// own-property check on the phase catalog, never a bare lookup. The
	// predicates (`has`/`hasPhase`) answer false for such ids; `table` (and
	// through it `run`) refuses them with the catalogued error.
	private isPluginOperationId(id: unknown): id is PluginOperationId {
		return typeof id === "string" && Object.hasOwn(this.phases, id);
	}

	private table<TId extends PluginOperationId>(id: TId): OperationHandlers<TId> {
		// Get-or-create mutates the tables and callers expect a handlers
		// object back, so an id outside the catalog refuses here instead of
		// returning undefined. The catalog is a closed union, so running or
		// registering under an unknown id is a caller bug worth surfacing.
		// Params carry only the operation (registration refuses earlier with
		// the phase included); this lookup is phase-agnostic.
		if (!this.isPluginOperationId(id)) {
			const operation = String(id);
			throw new DomainError("validation", `Operation ${operation} is not a known plugin operation`, {
				code: "plugin.operation_phase_unsupported",
				params: { operation },
			});
		}

		const existing = this.tables[id];
		if (existing) return existing;

		const created: OperationHandlers<TId> = { before: [], around: [], after: [] };
		// A computed key keeps the write independent of the other operations'
		// input shapes; reads through `id` recover the specific handler type.
		Object.assign(this.tables, { [id]: created });

		return created;
	}

	private count(handlers: { before: readonly unknown[]; around: readonly unknown[]; after: readonly unknown[] }): number {
		return handlers.before.length + handlers.around.length + handlers.after.length;
	}

	// The chain methods below are the only callers of these contributions and
	// always pass deep-frozen clones (runBefore/runAfter/runAround), so the
	// wrappers hand that frozen object straight to the handler: a second
	// clone+freeze bought nothing, as the frozen object is already isolated
	// from server state and a handler cannot mutate it.
	private beforeContribution<TId extends PluginOperationId>(
		id: TId,
		pluginId: string,
		handler: PluginBeforeHandler<TId>,
		priority: number | undefined,
	): BeforeContribution<TId> {
		return {
			pluginId,
			priority: priority ?? 100,
			// Operation handlers are not the caller's plugin route: they run without
			// that route's request context, like event and hook handlers. For
			// `around`, the handler's `next()` runs inside this same context-free
			// continuation, so downstream handlers and core inherit no context either.
			run: (input) =>
				withTimeoutIfThenable(
					runWithoutPluginRequestContext(() => handler(input)),
					this.timeoutMs,
					`Plugin operation ${id} before`,
				),
		};
	}

	private afterContribution<TId extends PluginOperationId>(
		id: TId,
		pluginId: string,
		handler: PluginAfterHandler<TId>,
		priority: number | undefined,
	): AfterContribution<TId> {
		return {
			pluginId,
			priority: priority ?? 100,
			run: (input, output) =>
				withTimeoutIfThenable(
					runWithoutPluginRequestContext(() => handler(input, output)),
					this.timeoutMs,
					`Plugin operation ${id} after`,
				),
		};
	}

	private aroundContribution<TId extends PluginOperationId>(
		id: TId,
		pluginId: string,
		handler: PluginAroundHandler<TId>,
		priority: number | undefined,
	): AroundContribution<TId> {
		return {
			pluginId,
			priority: priority ?? 100,
			run: (input, next) =>
				withTimeoutIfThenable(
					runWithoutPluginRequestContext(() => handler(input, next)),
					this.timeoutMs,
					`Plugin operation ${id} around`,
				),
		};
	}

	private insert<TId extends PluginOperationId, TEntry extends Contribution<TId>>(
		id: TId,
		phase: PluginOperationPhase,
		contribution: TEntry,
		entries: TEntry[],
	): () => void {
		if (entries.some((entry) => entry.pluginId === contribution.pluginId)) {
			throw new DomainError("conflict", `Plugin ${contribution.pluginId} already registers ${phase} on ${id}`, {
				code: "plugin.operation_duplicate",
				params: { operation: id, phase, plugin: contribution.pluginId },
			});
		}
		if (entries.length >= PLUGIN_MAX_OPERATION_HANDLERS_PER_PHASE) {
			throw new DomainError("validation", `Operation ${id} has too many ${phase} handlers`, {
				code: "plugin.operation_limit",
				params: { operation: id, phase, max: PLUGIN_MAX_OPERATION_HANDLERS_PER_PHASE },
			});
		}

		entries.push(contribution);
		entries.sort((left, right) => left.priority - right.priority || left.pluginId.localeCompare(right.pluginId));

		return () => this.remove(entries, contribution);
	}

	private remove(entries: ContributionBase[], contribution: ContributionBase): void {
		const index = entries.indexOf(contribution);
		if (index !== -1) entries.splice(index, 1);
	}

	private dropPlugin(entries: ContributionBase[], pluginId: string): void {
		for (let index = entries.length - 1; index >= 0; index--) {
			if (entries[index]?.pluginId === pluginId) entries.splice(index, 1);
		}
	}

	private async runBefore<TId extends PluginOperationId>(
		id: TId,
		handlers: OperationHandlers<TId>,
		input: PluginOperationInput<TId>,
	): Promise<BeforeResult<TId>> {
		if (handlers.before.length === 0) return { input, frozenEcho: undefined };

		let transformed = input;
		let frozen = deepFreeze(structuredClone(input));

		for (const [index, contribution] of handlers.before.entries()) {
			const current = frozen;
			const result = await this.invokeGuarded(id, "before", contribution.pluginId, () => contribution.run(current));
			if (result === undefined) continue;

			transformed = result;
			// Skip the clone when the handler returned its already-frozen input
			// (still the frozen input for the next handler) and after the last
			// handler (the clone would be discarded; the returned value has
			// always been the handler's own object).
			if (result !== current && index < handlers.before.length - 1) {
				frozen = deepFreeze(structuredClone(result));
			}
		}

		return { input: transformed, frozenEcho: transformed === frozen ? frozen : undefined };
	}

	private async runAfter<TId extends PluginOperationId>(
		id: TId,
		handlers: OperationHandlers<TId>,
		input: PluginOperationInput<TId>,
		output: PluginOperationOutput<TId>,
		frozenEcho: Readonly<PluginOperationInput<TId>> | undefined,
	): Promise<PluginOperationOutput<TId>> {
		if (handlers.after.length === 0) return output;

		// An echoed `frozenEcho` is the deep-frozen clone core already received
		// as its input, so core cannot have mutated it and a fresh clone would
		// be value-identical; reuse it. A transformed input has no echo and is
		// still cloned here, after core ran, exactly as before.
		const frozenInput = frozenEcho ?? deepFreeze(structuredClone(input));
		let transformed = output;
		let frozenOutput = deepFreeze(structuredClone(output));

		// Live array, like runBefore: a handler registered or removed mid-operation
		// can make the loop run one handler twice or skip one - unspecified and
		// only reachable when plugin registration mutates during an operation.
		for (let index = handlers.after.length - 1; index >= 0; index--) {
			const contribution = handlers.after[index];
			if (!contribution) continue;
			const current = frozenOutput;
			const result = await this.invokeGuarded(id, "after", contribution.pluginId, () => contribution.run(frozenInput, current));
			if (result === undefined) continue;

			transformed = result;
			// Same skips as runBefore: a returned frozen input is already the
			// frozen output for the next handler, and after the last handler
			// the clone would only be discarded.
			if (result !== current && index > 0) {
				frozenOutput = deepFreeze(structuredClone(result));
			}
		}

		return transformed;
	}

	private async runAround<TId extends PluginOperationId>(
		id: TId,
		handlers: OperationHandlers<TId>,
		input: PluginOperationInput<TId>,
		execute: (input: PluginOperationInput<TId>) => Promise<PluginOperationOutput<TId>>,
	): Promise<PluginOperationOutput<TId>> {
		// No around handler will read the input, so skip the clone entirely and
		// run core on the caller's object exactly as the no-plugin path does.
		if (handlers.around.length === 0) return await execute(input);

		const frozen = deepFreeze(structuredClone(input));
		const wrap = (index: number): (() => Promise<PluginOperationOutput<TId>>) => {
			const head = handlers.around[index];
			if (!head) return async () => await execute(input);

			const downstream = wrap(index - 1);
			return async () => await this.invokeAround(id, head, frozen, downstream);
		};

		return await wrap(handlers.around.length - 1)();
	}

	private async invokeGuarded<TResult>(
		id: PluginOperationId,
		phase: "before" | "after",
		pluginId: string,
		run: () => TResult | Promise<TResult>,
	): Promise<TResult | undefined> {
		const invocation = this.reliability.beginInvocation(id, phase, pluginId);
		if (invocation.skip) return undefined;

		try {
			const result = await run();
			this.reliability.completeInvocation(invocation, true);

			return result;
		} catch (error) {
			this.reliability.completeInvocation(invocation, false, error instanceof PluginOperationRejection);
			this.handleFailure(id, phase, pluginId, error);

			return undefined;
		}
	}

	private async invokeAround<TId extends PluginOperationId>(
		id: TId,
		contribution: AroundContribution<TId>,
		input: Readonly<PluginOperationInput<TId>>,
		next: () => Promise<PluginOperationOutput<TId>>,
	): Promise<PluginOperationOutput<TId>> {
		const invocation = this.reliability.beginInvocation(id, "around", contribution.pluginId);
		if (invocation.skip) return await next();

		let downstream: Promise<PluginOperationOutput<TId>> | undefined;
		const downstreamState: { rejected: boolean; error: unknown } = { rejected: false, error: undefined };
		const callNext = async (): Promise<PluginOperationOutput<TId>> => {
			try {
				return await next();
			} catch (error) {
				downstreamState.rejected = true;
				downstreamState.error = error;
				throw error;
			}
		};
		const invokeNext = (): Promise<PluginOperationOutput<TId>> => (downstream ??= callNext());

		try {
			const result = await contribution.run(input, invokeNext);
			this.reliability.completeInvocation(invocation, true);

			return result;
		} catch (error) {
			// A downstream rejection is not the around plugin's own failure: it must
			// neither open that plugin's circuit nor count toward its failures.
			const downstreamFailure = downstreamState.rejected && error === downstreamState.error;
			this.reliability.completeInvocation(invocation, false, error instanceof PluginOperationRejection || downstreamFailure);
			if (error instanceof PluginOperationRejection) this.reject(id, "around", contribution.pluginId, error);

			this.logger.error(`Plugin operation ${id} around failed`, error, { pluginId: contribution.pluginId });
			// A failure after `next()` must not run core twice; a rejected downstream
			// promise is returned so its own error still reaches the caller.
			return await invokeNext();
		}
	}

	private handleFailure(id: PluginOperationId, phase: PluginOperationPhase, pluginId: string, error: unknown): void {
		if (error instanceof PluginOperationRejection) this.reject(id, phase, pluginId, error);

		this.logger.error(`Plugin operation ${id} ${phase} failed`, error, { pluginId });
	}

	private reject(id: PluginOperationId, phase: PluginOperationPhase, pluginId: string, error: PluginOperationRejection): never {
		throw new DomainError("forbidden", error.message, {
			code: "plugin.operation_rejected",
			params: { operation: id, phase, plugin: pluginId },
			cause: error,
		});
	}
}

export const pluginOperationBus = new PluginOperationBus();
