import type { LogMeta } from "@reelvault/sdk/common";
import type { PluginOperationId, PluginOperationPhase } from "@reelvault/sdk/plugin";

import { MINUTE } from "@/config/server/server.constants";

export type PluginOperationCircuitState = "closed" | "open" | "half-open";

/** Failure-isolation snapshot for one plugin, operation and phase. */
export interface PluginOperationStats {
	pluginId: string;
	operation: PluginOperationId;
	phase: PluginOperationPhase;
	/** Failures inside the current window, not a lifetime total. */
	failures: number;
	lastFailureAt: number | null;
	/** Shared by every phase of the same plugin/operation pair. */
	circuitState: PluginOperationCircuitState;
	/** Contributions skipped while the circuit was open or half-open. */
	skipped: number;
}

/** Test and admin seams for the failure-isolation policy. */
export interface PluginOperationReliabilityOptions {
	failureThreshold?: number | undefined;
	failureWindowMs?: number | undefined;
	cooldownMs?: number | undefined;
	maxTrackedPairs?: number | undefined;
	now?: (() => number) | undefined;
}

interface PhaseFailures {
	failuresAt: number[];
	lastFailureAt: number | null;
	skipped: number;
}

interface TrackedPair {
	pluginId: string;
	operation: PluginOperationId;
	circuitState: PluginOperationCircuitState;
	nextProbeAt: number;
	probing: boolean;
	phases: Map<PluginOperationPhase, PhaseFailures>;
}

/** One contribution's reservation: either it runs, it is skipped, or it is the single recovery probe. */
export interface OperationInvocation {
	key: string;
	operation: PluginOperationId;
	phase: PluginOperationPhase;
	pluginId: string;
	skip: boolean;
	probe: boolean;
}

interface ReliabilityLogger {
	info(message: string, meta?: LogMeta): void;
	warn(message: string, meta?: LogMeta): void;
}

const DEFAULT_FAILURE_THRESHOLD = 5;
const DEFAULT_FAILURE_WINDOW_MS = MINUTE;
const DEFAULT_COOLDOWN_MS = 5 * MINUTE;
const DEFAULT_MAX_TRACKED_PAIRS = 256;

function pairKey(pluginId: string, operation: PluginOperationId): string {
	return `${pluginId}\u0000${operation}`;
}

/**
 * Bounded per-plugin/operation failure memory and a circuit for each pair.
 * Ordinary failures inside the window open the circuit; while open, calls are
 * skipped until the cooldown allows one probe. A rejection or a downstream
 * failure is suppressed by the caller and never recorded here.
 */
export class PluginOperationReliability {
	private readonly pairs = new Map<string, TrackedPair>();
	private readonly logger: ReliabilityLogger;
	private readonly failureThreshold: number;
	private readonly failureWindowMs: number;
	private readonly cooldownMs: number;
	private readonly maxTrackedPairs: number;
	private readonly now: () => number;

	constructor(logger: ReliabilityLogger, options: PluginOperationReliabilityOptions = {}) {
		this.logger = logger;
		this.failureThreshold = Math.max(1, options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD);
		this.failureWindowMs = Math.max(0, options.failureWindowMs ?? DEFAULT_FAILURE_WINDOW_MS);
		this.cooldownMs = Math.max(0, options.cooldownMs ?? DEFAULT_COOLDOWN_MS);
		this.maxTrackedPairs = Math.max(1, options.maxTrackedPairs ?? DEFAULT_MAX_TRACKED_PAIRS);
		this.now = options.now ?? (() => Date.now());
	}

	/** Snapshot of every tracked plugin/operation/phase pair, oldest pair first. */
	getStats(): PluginOperationStats[] {
		const now = this.now();
		const stats: PluginOperationStats[] = [];
		for (const pair of this.pairs.values()) {
			for (const [phase, state] of pair.phases) {
				stats.push({
					pluginId: pair.pluginId,
					operation: pair.operation,
					phase,
					failures: this.recentFailures(state, now),
					lastFailureAt: state.lastFailureAt,
					circuitState: pair.circuitState,
					skipped: state.skipped,
				});
			}
		}

		return stats;
	}

	/** Clears circuit, failure history and skip counts; without an operation, for every operation of the plugin. */
	reset(pluginId: string, operation?: PluginOperationId): void {
		if (operation === undefined) {
			this.clearPlugin(pluginId);

			return;
		}

		const key = pairKey(pluginId, operation);
		const pair = this.pairs.get(key);
		if (!pair) return;
		if (pair.circuitState !== "closed") {
			this.logger.info("Plugin operation circuit reset", { pluginId, operation });
		}
		this.pairs.delete(key);
	}

	clearPlugin(pluginId: string): void {
		for (const [key, pair] of this.pairs) {
			if (pair.pluginId === pluginId) this.pairs.delete(key);
		}
	}

	/** Reserves this contribution's execution, unless the plugin's circuit skips it. */
	beginInvocation(operation: PluginOperationId, phase: PluginOperationPhase, pluginId: string): OperationInvocation {
		const key = pairKey(pluginId, operation);
		const invocation: OperationInvocation = { key, operation, phase, pluginId, skip: false, probe: false };
		const pair = this.pairs.get(key);
		// No tracked pair means no circuit and no failure history: stay on the hot path.
		if (!pair || pair.circuitState === "closed") return invocation;

		const now = this.now();
		if (pair.circuitState === "open") {
			if (now < pair.nextProbeAt) {
				invocation.skip = true;
				this.incrementSkipped(pair, phase);

				return invocation;
			}
			pair.circuitState = "half-open";
			this.logger.warn("Plugin operation circuit is half-open; allowing one probe", { pluginId, operation });
		}
		if (pair.probing) {
			invocation.skip = true;
			this.incrementSkipped(pair, phase);

			return invocation;
		}
		pair.probing = true;
		invocation.probe = true;

		return invocation;
	}

	completeInvocation(invocation: OperationInvocation, succeeded: boolean, suppressed = false): void {
		if (!invocation.probe) {
			if (!(succeeded || suppressed)) this.recordFailure(invocation.operation, invocation.phase, invocation.pluginId);

			return;
		}

		const pair = this.pairs.get(invocation.key);
		if (!pair) return;
		pair.probing = false;
		// Rejections and downstream failures do not resolve the probe either way.
		if (suppressed) return;

		if (succeeded) {
			pair.circuitState = "closed";
			for (const state of pair.phases.values()) state.failuresAt.length = 0;
			this.logger.info("Plugin operation circuit closed after a successful probe", {
				pluginId: invocation.pluginId,
				operation: invocation.operation,
			});

			return;
		}

		pair.circuitState = "open";
		pair.nextProbeAt = this.now() + this.cooldownMs;
		this.recordFailure(invocation.operation, invocation.phase, invocation.pluginId);
		this.logger.warn("Plugin operation circuit reopened after a failed probe", {
			pluginId: invocation.pluginId,
			operation: invocation.operation,
			nextProbeAt: pair.nextProbeAt,
		});
	}

	private recordFailure(operation: PluginOperationId, phase: PluginOperationPhase, pluginId: string): void {
		const key = pairKey(pluginId, operation);
		let pair = this.pairs.get(key);
		if (!pair) {
			pair = { pluginId, operation, circuitState: "closed", nextProbeAt: 0, probing: false, phases: new Map() };
			this.pairs.set(key, pair);
			if (this.pairs.size > this.maxTrackedPairs) {
				const oldest = this.pairs.keys().next().value;
				if (oldest !== undefined) this.pairs.delete(oldest);
			}
		}
		let state = pair.phases.get(phase);
		if (!state) {
			state = { failuresAt: [], lastFailureAt: null, skipped: 0 };
			pair.phases.set(phase, state);
		}

		const now = this.now();
		const cutoff = now - this.failureWindowMs;
		state.failuresAt = state.failuresAt.filter((at) => at >= cutoff);
		state.failuresAt.push(now);
		if (state.failuresAt.length > this.failureThreshold) state.failuresAt.shift();
		state.lastFailureAt = now;

		if (pair.circuitState === "closed" && this.countRecent(pair, now) >= this.failureThreshold) {
			pair.circuitState = "open";
			pair.nextProbeAt = now + this.cooldownMs;
			this.logger.warn("Plugin operation circuit opened after repeated failures", {
				pluginId,
				operation,
				failures: this.failureThreshold,
				nextProbeAt: pair.nextProbeAt,
			});
		}
	}

	private incrementSkipped(pair: TrackedPair, phase: PluginOperationPhase): void {
		let state = pair.phases.get(phase);
		if (!state) {
			state = { failuresAt: [], lastFailureAt: null, skipped: 0 };
			pair.phases.set(phase, state);
		}
		state.skipped += 1;
	}

	private recentFailures(state: PhaseFailures, now: number): number {
		const cutoff = now - this.failureWindowMs;
		let count = 0;
		for (const at of state.failuresAt) {
			if (at >= cutoff) count++;
		}

		return count;
	}

	private countRecent(pair: TrackedPair, now: number): number {
		const cutoff = now - this.failureWindowMs;
		let total = 0;
		for (const state of pair.phases.values()) {
			for (const at of state.failuresAt) {
				if (at >= cutoff) total++;
			}
		}

		return total;
	}
}
