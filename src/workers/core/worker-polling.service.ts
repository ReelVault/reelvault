import type { WorkerDefinition } from "@reelvault/sdk/common";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { PROTECTED_WORKER_IDS } from "@/config/worker-ids.utils";
import type { ClaimNextInput, WorkerItem } from "@/repositories/workers/worker-jobs.types";
import { terminalizePendingForUnregisteredWorker } from "@/repositories/workers/worker-jobs/maintenance.writer";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { detach } from "@/utils/async/promise.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { unprimeCancelledMetadataRefresh } from "@/workers/utils/metadata-refresh-cancel.utils";
import { getWorkerClaimPacing } from "@/workers/worker.types";

import { getWorkerRuntime } from "./worker.runtime";

/**
 * Cadence of the full pending-worker discovery sweep. Between sweeps the poll
 * only probes the registered workers, so a large due backlog for one worker is
 * not re-scanned on every tick; unregistered workers are still discovered (and
 * grace-checked) within one sweep interval.
 */
const DISCOVERY_SWEEP_INTERVAL_MS = 60_000;

/** One registered worker with a free per-worker slot, awaiting its share of the global pool. */
interface ClaimCandidate {
	workerId: string;
	definition: WorkerDefinition;
	freeSlots: number;
	isProtected: boolean;
	input: ClaimNextInput;
}

/**
 * Splits `budget` interleaved across workers in claim order — one slot per
 * worker per round, so the first worker cannot take the whole pool while a
 * later worker waits. `nonProtectedBudget` caps the non-protected share and
 * holds back the protected reserve during the first pass.
 */
function allocateInterleaved(
	ordered: readonly ClaimCandidate[],
	demandByWorker: ReadonlyMap<string, number>,
	budget: number,
	nonProtectedBudget: number,
): Map<string, number> {
	const allocations = new Map<string, number>();
	let allocatedTotal = 0;
	let allocatedNonProtected = 0;
	let progressed = true;
	while (progressed && allocatedTotal < budget) {
		progressed = false;
		for (const candidate of ordered) {
			if (allocatedTotal >= budget) break;
			const allocated = allocations.get(candidate.workerId) ?? 0;
			if (allocated >= (demandByWorker.get(candidate.workerId) ?? 0)) continue;
			if (!candidate.isProtected && allocatedNonProtected >= nonProtectedBudget) continue;
			allocations.set(candidate.workerId, allocated + 1);
			allocatedTotal++;
			if (!candidate.isProtected) allocatedNonProtected++;
			progressed = true;
		}
	}

	return allocations;
}

/** Claim entries for the workers an allocation round gave at least one slot. */
function claimEntriesFor(
	ordered: readonly ClaimCandidate[],
	allocations: ReadonlyMap<string, number>,
): Array<{ candidate: ClaimCandidate; max: number }> {
	const entries: Array<{ candidate: ClaimCandidate; max: number }> = [];
	for (const candidate of ordered) {
		const max = allocations.get(candidate.workerId) ?? 0;
		if (max > 0) entries.push({ candidate, max });
	}

	return entries;
}

/** Folds one claim pass's batches into the per-worker tally; returns how many rows it claimed. */
function collectClaimed(
	claimedByWorker: Map<string, WorkerItem[]>,
	entries: ReadonlyArray<{ candidate: ClaimCandidate; max: number }>,
	batches: readonly WorkerItem[][],
): number {
	let claimedTotal = 0;
	for (const [index, entry] of entries.entries()) {
		const claimed = batches[index] ?? [];
		const existing = claimedByWorker.get(entry.candidate.workerId) ?? [];
		claimedByWorker.set(entry.candidate.workerId, [...existing, ...claimed]);
		claimedTotal += claimed.length;
	}

	return claimedTotal;
}

/**
 * Second-pass entries for the slots the first pass could not claim. Workers
 * the first pass never entered go first; workers it fully served may top up;
 * workers that claimed less than allocated are blocked or exhausted and are
 * skipped, so their share is redistributed instead of burned again.
 */
function secondPassEntries(
	ordered: readonly ClaimCandidate[],
	firstAllocations: ReadonlyMap<string, number>,
	claimedByWorker: ReadonlyMap<string, WorkerItem[]>,
	leftoverSlots: number,
): Array<{ candidate: ClaimCandidate; max: number }> {
	const unentered: ClaimCandidate[] = [];
	const enteredEligible: ClaimCandidate[] = [];
	const remainingDemand = new Map<string, number>();
	for (const candidate of ordered) {
		const claimedCount = claimedByWorker.get(candidate.workerId)?.length ?? 0;
		const demandLeft = candidate.freeSlots - claimedCount;
		if (demandLeft <= 0) continue;
		remainingDemand.set(candidate.workerId, demandLeft);
		const allocated = firstAllocations.get(candidate.workerId) ?? 0;
		if (allocated === 0) unentered.push(candidate);
		else if (claimedCount >= allocated) enteredEligible.push(candidate);
	}
	const secondOrder = [...unentered, ...enteredEligible];

	return claimEntriesFor(secondOrder, allocateInterleaved(secondOrder, remainingDemand, leftoverSlots, leftoverSlots));
}

export class WorkerPollingService {
	readonly serviceName = "WorkerPollingService";
	readonly logger = createLogger("WorkerPollingService");

	private runnerId = "default-runner";
	private pollTimer?: Timer | undefined;
	private pollDebounceTimer?: Timer | undefined;
	private isPolling = false;
	private isRunning = false;
	private lastPollAt = Date.now();
	/** Last full discovery sweep; zero forces a sweep on the first poll after (re)start. */
	private lastDiscoverySweepAt = 0;
	/** Bumped when a wedged poll is superseded, so its late `finally` cannot reset the new poll's state. */
	private pollGeneration = 0;
	/** The poll currently in flight, so shutdown can wait for it instead of draining a moving target. */
	private inflightPoll: Promise<void> | null = null;
	/** Consecutive polls that found no pending work — drives the idle backoff. */
	private emptyPolls = 0;
	/** Set when work arrives while a poll is already running, so it is not lost to the in-flight guard. */
	private pollAgain = false;
	/** First tick at which each unknown worker id was seen, for the grace window. */
	private readonly unregisteredSeenAt = new Map<string, number>();
	/** Unknown worker ids already terminalized in this process — never write or warn twice. */
	private readonly terminalizedUnregistered = new Set<string>();
	/** Rotating claim start, so pending order alone never decides who gets the slots. */
	private claimRotation = 0;

	setRunnerId(runnerId: string): void {
		this.runnerId = runnerId;
	}

	get lastPollTimestamp(): number {
		return this.lastPollAt;
	}

	/** True while a poll is in flight; the watchdog uses it to keep checking a possibly wedged poll. */
	get isPollInFlight(): boolean {
		return this.isPolling;
	}

	start(): void {
		if (this.isRunning) return;

		this.isRunning = true;
		this.lastDiscoverySweepAt = 0;
		this.scheduleNextPoll();
		this.triggerPoll();
		this.logger.info("Worker polling loop started");
	}

	async stop(): Promise<void> {
		this.isRunning = false;
		if (this.pollTimer) {
			clearTimeout(this.pollTimer);
			this.pollTimer = undefined;
		}

		if (this.pollDebounceTimer) {
			clearTimeout(this.pollDebounceTimer);
			this.pollDebounceTimer = undefined;
		}

		// A poll can be between `findPendingWorkerIds` and `claimNextBatch` when
		// shutdown starts; drain() would snapshot the pool before it starts a job.
		const inflight = this.inflightPoll;
		if (inflight) {
			try {
				await inflight;
			} catch {
				// pollLogged already reports its own failure.
			}
		}

		this.logger.info("Worker polling loop stopped");
	}

	triggerPoll(): void {
		if (!this.isRunning) return;

		// An enqueue means fresh work — drop any idle backoff immediately.
		this.emptyPolls = 0;
		// A poll is already in flight. The work that just arrived may be beyond the
		// batch it already claimed, so remember to poll again once it finishes
		// instead of dropping the wake-up (the old debounce silently lost it).
		if (this.isPolling) {
			this.pollAgain = true;

			return;
		}

		if (this.pollDebounceTimer) return;

		this.pollDebounceTimer = setTimeout(() => {
			this.pollDebounceTimer = undefined;
			// Re-arm the periodic chain too: a recovery poll started from the
			// debounce used to leave the loop without a next scheduled poll.
			detach(this.pollAndReschedule());
		}, 10);
		this.pollDebounceTimer.unref();
	}

	/**
	 * Watchdog escalation: the polling loop looks wedged. Supersede the in-flight
	 * poll's state with a generation bump, then start a fresh one. The old poll
	 * may still settle later, but its `finally` can no longer clear the new
	 * poll's `isPolling` flag.
	 */
	recoverFromStall(): void {
		if (!this.isRunning) return;

		this.pollGeneration++;
		this.isPolling = false;
		this.pollAgain = false;
		this.triggerPoll();
	}

	private scheduleNextPoll(): void {
		if (!this.isRunning) return;

		if (this.pollTimer) clearTimeout(this.pollTimer);

		// Idle backoff: the base interval doubles per empty poll so a quiet server
		// stops paying one SELECT per second. Any enqueue resets it via triggerPoll;
		// latency for real work is unchanged. Both bounds are live settings.
		const { pollIntervalMs, idleBackoffCapMs } = serverConfig.workers.scheduling;
		const backoffMultiplier = Math.min(2 ** Math.min(this.emptyPolls, 4), idleBackoffCapMs / pollIntervalMs);
		const delay = Math.max(pollIntervalMs, Math.round(pollIntervalMs * backoffMultiplier));

		this.pollTimer = setTimeout(() => {
			detach(this.pollAndReschedule());
		}, delay);
		this.pollTimer.unref();
	}

	/**
	 * Poll wrapper that can never reject; polls report their own failures.
	 */
	private async pollLogged(): Promise<void> {
		const run = (async () => {
			try {
				await this.poll();
			} catch (error) {
				this.logger.error("Worker polling failed", error);
			}
		})();
		this.inflightPoll = run;

		try {
			await run;
		} finally {
			if (this.inflightPoll === run) this.inflightPoll = null;
		}
	}

	private async pollAndReschedule(): Promise<void> {
		await this.pollLogged();
		this.scheduleNextPoll();
	}

	/**
	 * Fresh read of the run flag: `poll()` awaits, and TypeScript keeps narrowing
	 * `this.isRunning` to `true` across awaits, so reading the field directly in
	 * the `finally` below would be flagged as always-true (and the runtime value
	 * can genuinely change when `stop()` runs mid-poll).
	 */
	private isRunningNow(): boolean {
		return this.isRunning;
	}

	/**
	 * A worker id can be briefly absent while a plugin reloads, and the explicit
	 * `unregisterWorker` path already cancels its pending jobs as the fast path.
	 * Only jobs still pending after a full grace window are truly orphaned. Each
	 * id is then handled once per registration: a long-lived poll loop must
	 * neither rewrite those rows again nor repeat the warning on every tick,
	 * while a worker that comes back starts over. A re-registration is only
	 * observed when the worker has due work, so a mark can outlive a comeback
	 * that never polls in.
	 */
	private async handleUnregisteredWorker(workerId: string, now: Date): Promise<void> {
		if (this.terminalizedUnregistered.has(workerId)) return;

		const firstSeenAt = this.unregisteredSeenAt.get(workerId) ?? now.getTime();
		this.unregisteredSeenAt.set(workerId, firstSeenAt);
		if (now.getTime() - firstSeenAt < serverConfig.workers.scheduling.unregisteredGraceMs) return;

		try {
			const failed = await terminalizePendingForUnregisteredWorker(workerId);
			// Marked only after the write succeeded: a failed attempt must be
			// retried instead of being skipped for the process lifetime.
			this.terminalizedUnregistered.add(workerId);
			this.logger.warn("Pending jobs of an unregistered worker were failed", { workerId, failed });
		} catch (error) {
			// Back off one grace window before retrying: a permanently failing
			// write must not retry (and log) on every poll.
			this.unregisteredSeenAt.set(workerId, now.getTime());
			this.logger.error("Could not terminalize pending jobs of an unregistered worker", error, { workerId });
		}
	}

	/** A superseded claim pass never starts its rows; a failed release leaves them to lease recovery. */
	private async releaseSupersededClaims(claimed: ReadonlyArray<{ id: string; claimToken: string | null }>): Promise<void> {
		if (claimed.length === 0) return;

		try {
			const released = await workerJobRepository.releaseClaimed(claimed);
			this.logger.debug("Released a superseded poll's claimed jobs", { released });
		} catch (error) {
			this.logger.error("Could not release a superseded poll's claimed jobs", error);
		}
	}

	/**
	 * One postpone per paced worker at boot: the claim gate lives in memory, so a
	 * fresh process re-arms the backlog once instead of rewriting it after every
	 * finished job. Rows already scheduled later keep their time, and the pass
	 * runs before the first claim, so the gate and the schedule start together.
	 */
	async applyBootClaimPacing(): Promise<void> {
		const nowMs = Date.now();
		for (const definition of getWorkerRuntime().registry.getAll()) {
			const pacing = getWorkerClaimPacing(definition);
			if (!pacing) continue;

			const cooldownMs = pacing.cooldownMs();
			if (cooldownMs <= 0) continue;

			const pausedUntilMs = nowMs + cooldownMs;
			pacing.pausedUntilMs = pausedUntilMs;
			await workerJobRepository.postponePending(definition.id, new Date(pausedUntilMs));
		}
	}

	/** Registered workers with a free per-worker slot, in pending order. */
	private async buildClaimCandidates(
		workerIds: string[],
		runtime: ReturnType<typeof getWorkerRuntime>,
		activeJobIds: string[],
		now: Date,
	): Promise<ClaimCandidate[]> {
		const candidates: ClaimCandidate[] = [];
		for (const workerId of workerIds) {
			const definition = runtime.registry.get(workerId);
			if (!definition) {
				await this.handleUnregisteredWorker(workerId, now);

				continue;
			}
			// A worker that came back must get a fresh grace window and a fresh
			// terminalize attempt if it disappears again.
			this.unregisteredSeenAt.delete(workerId);
			this.terminalizedUnregistered.delete(workerId);

			// A paced worker (trickplay) waits out its cooldown here: its pending
			// backlog is left alone instead of being postponed after every finished job.
			const claimPacing = getWorkerClaimPacing(definition);
			if (claimPacing && claimPacing.pausedUntilMs > now.getTime()) continue;

			const effectiveConcurrency = definition.concurrency ?? serverConfig.workers.scheduling.defaultConcurrency;
			const freeSlots = effectiveConcurrency - runtime.pool.runningCountFor(workerId);
			if (freeSlots <= 0) continue;

			candidates.push({
				workerId,
				definition,
				freeSlots,
				isProtected: PROTECTED_WORKER_IDS.has(workerId),
				input: {
					workerId,
					runnerId: this.runnerId,
					concurrency: effectiveConcurrency,
					timeoutMs: definition.timeoutMs ?? serverConfig.workers.scheduling.defaultTimeoutMs,
					now,
					// Jobs whose handlers are still hanging in memory must not be
					// recovered and re-claimed by a parallel poll (double execution).
					excludeActiveIds: activeJobIds,
				},
			});
		}

		return candidates;
	}

	/** Rotates the pending order by one worker per claim and puts protected workers first. */
	private rotateCandidates(candidates: ClaimCandidate[]): ClaimCandidate[] {
		const startIndex = this.claimRotation % candidates.length;
		this.claimRotation++;
		// One pass over the rotated order partitions it: no slices, spreads or filters per claim.
		const protectedCandidates: ClaimCandidate[] = [];
		const regularCandidates: ClaimCandidate[] = [];
		for (let offset = 0; offset < candidates.length; offset++) {
			const candidate = candidates[(startIndex + offset) % candidates.length];
			if (candidate === undefined) continue;
			if (candidate.isProtected) protectedCandidates.push(candidate);
			else regularCandidates.push(candidate);
		}

		return [...protectedCandidates, ...regularCandidates];
	}

	/**
	 * Runs one claim pass, or returns null when the pass must not start its
	 * rows: a stop during the claim leaves them running for the watchdog to
	 * recover, while a superseded pass hands its rows (plus any earlier pass's)
	 * back to the queue so the replacement pass cannot overshoot the pool cap.
	 */
	private async claimPass(
		entries: ReadonlyArray<{ candidate: ClaimCandidate; max: number }>,
		generation: number,
		alreadyClaimed: readonly WorkerItem[],
	): Promise<WorkerItem[][] | null> {
		const batches = await workerJobRepository.claimNextBatchMany(
			entries.map((entry) => ({ input: entry.candidate.input, max: entry.max })),
			(cancelled) => {
				for (const item of cancelled) unprimeCancelledMetadataRefresh(item);
			},
		);
		if (!this.isRunningNow()) return null;
		if (generation !== this.pollGeneration) {
			await this.releaseSupersededClaims([...alreadyClaimed, ...batches.flat()]);

			return null;
		}

		return batches;
	}

	/**
	 * Claims every eligible worker, then starts the claimed jobs. Slots are
	 * allocated interleaved in a rotated, protected-first order; a second pass
	 * redistributes whatever the first pass could not actually claim (blocked
	 * candidates, an unneeded reserve), so the global budget is debited only by
	 * rows really claimed and no worker can take every slot ahead of the rest.
	 */
	private async claimAll(input: {
		workerIds: string[];
		runtime: ReturnType<typeof getWorkerRuntime>;
		maxGlobalPool: number;
		activeJobIds: string[];
		now: Date;
		generation: number;
	}): Promise<void> {
		const { workerIds, runtime, maxGlobalPool, activeJobIds, now, generation } = input;
		const candidates = await this.buildClaimCandidates(workerIds, runtime, activeJobIds, now);
		if (candidates.length === 0) return;

		const remainingSlots = maxGlobalPool - runtime.pool.totalRunningCount;
		if (remainingSlots <= 0) return;

		const ordered = this.rotateCandidates(candidates);

		const demand = new Map(candidates.map((candidate) => [candidate.workerId, candidate.freeSlots]));
		const reservedSlots = candidates.some((candidate) => candidate.isProtected) ? Math.min(1, remainingSlots) : 0;
		const firstAllocations = allocateInterleaved(ordered, demand, remainingSlots, remainingSlots - reservedSlots);
		const firstEntries = claimEntriesFor(ordered, firstAllocations);
		if (firstEntries.length === 0) return;

		const firstBatches = await this.claimPass(firstEntries, generation, []);
		if (!firstBatches) return;

		const claimedByWorker = new Map<string, WorkerItem[]>();
		const claimedTotal = collectClaimed(claimedByWorker, firstEntries, firstBatches);

		const leftoverSlots = remainingSlots - claimedTotal;
		if (leftoverSlots > 0) {
			const secondEntries = secondPassEntries(ordered, firstAllocations, claimedByWorker, leftoverSlots);
			if (secondEntries.length > 0) {
				const secondBatches = await this.claimPass(secondEntries, generation, firstBatches.flat());
				if (!secondBatches) return;
				collectClaimed(claimedByWorker, secondEntries, secondBatches);
			}
		}

		for (const candidate of ordered) {
			for (const item of claimedByWorker.get(candidate.workerId) ?? []) {
				if (!this.isRunningNow()) return;

				runtime.pool.start(candidate.definition, item);
			}
		}
	}

	/**
	 * Due worker ids for this tick: registered workers probed directly on the
	 * fast cadence, with the full discovery sweep at most once per
	 * `DISCOVERY_SWEEP_INTERVAL_MS` so unknown ids still reach
	 * `handleUnregisteredWorker`.
	 */
	private async findDueWorkerIds(now: Date, runtime: ReturnType<typeof getWorkerRuntime>): Promise<string[]> {
		if (now.getTime() - this.lastDiscoverySweepAt >= DISCOVERY_SWEEP_INTERVAL_MS) {
			const discovered = await workerJobRepository.findPendingWorkerIds(now);
			this.lastDiscoverySweepAt = now.getTime();

			return discovered;
		}

		return await workerJobRepository.findPendingWorkerIdsAmong(
			runtime.registry.getAll().map((definition) => definition.id),
			now,
		);
	}

	async poll(): Promise<void> {
		if (!this.isRunningNow() || this.isPolling) return;

		const generation = ++this.pollGeneration;
		this.isPolling = true;
		this.lastPollAt = Date.now();

		try {
			const now = new Date();
			const runtime = getWorkerRuntime();
			const maxGlobalPool = systemResourcesService.getWorkerPoolMaxConcurrent();
			if (runtime.pool.totalRunningCount >= maxGlobalPool) {
				// Slot release is event-driven (onSlotFreed), but counting this as an
				// empty poll lets the idle backoff engage instead of waking pointlessly.
				this.emptyPolls++;

				return;
			}

			const pendingWorkerIds = await this.findDueWorkerIds(now, runtime);
			// `stop()` may have run while the query was in flight; starting a job
			// now would land after the drain snapshot.
			if (!this.isRunningNow()) return;
			if (pendingWorkerIds.length === 0) {
				this.emptyPolls++;

				return;
			}

			this.emptyPolls = 0;

			// Snapshot once per poll: rebuilding the set per worker is O(workers x
			// running), and jobs started below are already claimed (status running),
			// so they cannot be recovered again within this tick.
			const activeJobIds = runtime.pool.getActiveJobIds();

			await this.claimAll({ workerIds: pendingWorkerIds, runtime, maxGlobalPool, activeJobIds, now, generation });
		} finally {
			// A superseded poll must not clear the flag of the poll that replaced it.
			if (generation === this.pollGeneration) {
				this.isPolling = false;
				// Drain a wake-up that arrived while this poll was running.
				if (this.pollAgain && this.isRunning) {
					this.pollAgain = false;
					this.triggerPoll();
				}
			}
		}
	}
}
