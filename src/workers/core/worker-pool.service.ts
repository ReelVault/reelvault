import type { ErrorCode, WorkerDefinition, WorkerHandlerContext } from "@reelvault/sdk/common";
import { computePluginJobRetryDelay } from "@reelvault/sdk/plugin";

import { MINUTE } from "@/config/server/server.constants";
import { workerConfig } from "@/config/server/workers.config";
import { RESTART_CAPPED_WORKER_IDS } from "@/config/worker-ids.utils";
import { realtimeService } from "@/modules/realtime/realtime.service";
import type { WorkerItem } from "@/repositories/workers/worker-jobs.types";
import { cancelRunningWithSchedule, type ScheduleFold } from "@/repositories/workers/worker-jobs/claims.writer";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { type WorkerExecutionRecord, workerSchedulesRepository } from "@/repositories/workers/worker-schedules.repository";
import { adminFailureNotificationService } from "@/services/admin/dashboard/admin-failure-notification.service";
import { detach } from "@/utils/async/promise.utils";
import { DomainError, type DomainErrorCategory, errorMessage } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { safeParseJson } from "@/utils/text/json.utils";
import { unprimeCancelledMetadataRefreshes } from "@/workers/utils/metadata-refresh-cancel.utils";
import { buildAbandonedWorkerFailureDetails, buildWorkerFailureDetails } from "@/workers/utils/worker-failure.utils";
import { isWorkerDeferred } from "@/workers/worker.types";

import type { ActiveExecution, BatchingOptions, ExecutionAbortReason } from "./worker-pool.types";
import { WorkerProgressBatcher } from "./worker-progress.writer";
import { WorkerTerminalBatcher } from "./worker-terminal.writer";

/** Stable job-failure codes for the four ways the pool can stop a running job. */
const ABORT_ERRORS: Record<ExecutionAbortReason, { category: DomainErrorCategory; code: ErrorCode }> = {
	cancel: { category: "conflict", code: "worker.cancelled" },
	rescue: { category: "conflict", code: "worker.rescued" },
	shutdown: { category: "conflict", code: "worker.shutting_down" },
	timeout: { category: "timeout", code: "worker.timed_out" },
};

/** Bound on `drain()` so a stuck handler cannot stall shutdown past the force-exit timer. */
const DEFAULT_DRAIN_TIMEOUT_MS = 10_000;
const DEFAULT_WORKER_TIMEOUT_MS = 5 * MINUTE;
/** Handlers report progress per processed item; DB writes are throttled to this cadence. */
const PROGRESS_WRITE_MIN_INTERVAL_MS = 1_000;

export class WorkerExecutionPoolService {
	readonly serviceName = "WorkerExecutionPoolService";
	readonly logger = createLogger("WorkerExecutionPoolService");

	private readonly running = new Map<string, ActiveExecution>();
	/**
	 * Force-released jobs whose row is not terminal yet. Their handler may still
	 * be alive, so a poll or watchdog pass must not recover and re-claim the row
	 * between the slot release and the finalize write.
	 */
	private readonly finalizing = new Set<string>();
	private readonly runningCountByWorker = new Map<string, number>();
	private runnerId = "default-runner";
	private onSlotFreedCallback?: (() => void) | undefined;
	private readonly graceOverride: number | undefined;
	private readonly terminalBatcher: WorkerTerminalBatcher;
	private readonly progressBatcher: WorkerProgressBatcher;

	/** The grace period and batch limits are injectable so both can be verified without waiting. */
	constructor(forceReleaseGraceMs?: number, batching: BatchingOptions = {}) {
		this.graceOverride = forceReleaseGraceMs;
		this.terminalBatcher = new WorkerTerminalBatcher((message, error, context) => this.logger.error(message, error, context), batching);
		this.progressBatcher = new WorkerProgressBatcher(
			(message, error, context) => this.logger.error(message, error, context),
			batching.progress,
		);
	}

	/** How long a handler may ignore the abort signal before its slot is reclaimed — live for an injected override. */
	private get forceReleaseGraceMs(): number {
		return this.graceOverride ?? workerConfig.workers.scheduling.forceReleaseGraceMs;
	}

	setRunnerId(runnerId: string): void {
		this.runnerId = runnerId;
	}

	onSlotFreed(callback: () => void): void {
		this.onSlotFreedCallback = callback;
	}

	get totalRunningCount(): number {
		return this.running.size;
	}

	runningCountFor(workerId: string): number {
		return this.runningCountByWorker.get(workerId) ?? 0;
	}

	getRunningCounts(): Record<string, number> {
		const counts: Record<string, number> = {};
		for (const [id, count] of this.runningCountByWorker) {
			if (count > 0) counts[id] = count;
		}

		return counts;
	}

	start(definition: WorkerDefinition, item: WorkerItem): void {
		const controller = new AbortController();
		const timeoutMs = definition.timeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
		// `promise` is a placeholder: runExecution needs the `exec` handle, so it is
		// assigned right after construction (and before the timeout could fire).
		const exec: ActiveExecution = { workerId: definition.id, item, controller, startedAt: Date.now(), promise: Promise.resolve() };

		this.armTimeout(exec, item.id, timeoutMs);

		exec.promise = this.runExecution(definition, item, controller, exec);
		this.running.set(item.id, exec);
		const prev = this.runningCountByWorker.get(definition.id) ?? 0;
		this.runningCountByWorker.set(definition.id, prev + 1);

		// The polling loop does not await executions (drain does); a failure inside
		// the finalize path must still not surface as an unhandled rejection.
		detach(
			(async () => {
				try {
					await exec.promise;
				} catch (error) {
					this.logger.error("Worker execution failed to finalize", error, { workerId: definition.id, taskId: item.id });
				}
			})(),
		);
	}

	private armTimeout(exec: ActiveExecution, jobId: string, timeoutMs: number): void {
		if (exec.timeoutTimer) clearTimeout(exec.timeoutTimer);

		exec.timeoutTimer = setTimeout(() => {
			this.logger.warn("Worker task execution timed out, aborting", { workerId: exec.workerId, taskId: jobId, timeoutMs });
			this.abortExecution(exec, jobId, "timeout", `Execution timed out after ${timeoutMs}ms`, "timeout grace period");
		}, timeoutMs);
		exec.timeoutTimer.unref();
	}

	/**
	 * Re-arms the abort timer to fire `additionalMs` from now. Handlers of
	 * workload-dependent workers call this as they make progress, so the fixed
	 * definition timeout acts as a stall guard instead of a hard total cap.
	 */
	extendTimeout(jobId: string, additionalMs: number): void {
		if (!(additionalMs > 0)) return;

		const exec = this.running.get(jobId);
		if (!exec || exec.abortReason !== undefined) return;

		this.armTimeout(exec, jobId, additionalMs);
	}

	private async runExecution(
		definition: WorkerDefinition,
		item: WorkerItem,
		controller: AbortController,
		exec: ActiveExecution,
	): Promise<void> {
		const parsed = safeParseJson(item.data);
		if (!parsed) {
			// The stored payload is not the JSON every definition expects — handlers
			// may still cope (string payloads), but the drift must be visible.
			this.logger.warn("Worker task payload is not valid JSON — passing it through raw", {
				workerId: exec.workerId,
				taskId: item.id,
			});
		}
		const data = parsed ?? item.data;
		const startedAt = new Date();
		const context = this.buildWorkerContext(item, data, controller, exec);

		try {
			const result = await definition.handler(context);
			const durationMs = Date.now() - startedAt.getTime();
			await this.handleTaskSuccess(item, exec, startedAt, durationMs, result);
		} catch (error) {
			const durationMs = Date.now() - startedAt.getTime();
			await this.handleTaskFailure(item, exec, startedAt, durationMs, error);
		} finally {
			this.clearTimers(exec);
			this.releaseSlot(item.id, exec);
		}
	}

	private buildWorkerContext(item: WorkerItem, data: unknown, controller: AbortController, exec: ActiveExecution): WorkerHandlerContext {
		return {
			taskId: item.id,
			workerId: item.workerId,
			operationId: item.operationId ?? undefined,
			data,
			attempt: item.attempts,
			signal: controller.signal,
			logger: this.logger,
			updateProgress: (percent: number) => {
				// Handlers that report floor(done*100/total) repeat the same integer
				// percent for long stretches; rewriting it every throttle window only
				// churns the WAL and the admin sockets. 100 always lands. The repeat
				// check runs before the clock read: a repeated percent returns without
				// paying for Date.now().
				const flooredPercent = Math.floor(percent);
				const repeats = percent !== 100 && flooredPercent === exec.lastProgressPercent;
				if (repeats) return Promise.resolve();
				const now = Date.now();
				const throttled = percent < 100 && now - (exec.lastProgressWriteAt ?? 0) < PROGRESS_WRITE_MIN_INTERVAL_MS;
				if (throttled) return Promise.resolve();
				exec.lastProgressWriteAt = now;
				exec.lastProgressPercent = flooredPercent;
				this.progressBatcher.enqueue(item, percent);
				// Same 1s throttle as the DB write — a small WS frame instead of the
				// client polling operations every few seconds.
				realtimeService.broadcastToAdmins("worker:progress", {
					jobId: item.id,
					operationId: item.operationId ?? undefined,
					workerId: item.workerId,
					percent,
				});

				return Promise.resolve();
			},
			// Bound to this execution: a late handler must not extend a newer attempt.
			// extendTimeout itself refuses once this execution has been aborted.
			extendTimeout: (additionalMs: number) => {
				if (this.running.get(item.id) === exec) this.extendTimeout(item.id, additionalMs);
			},
		};
	}

	private async handleTaskSuccess(
		item: WorkerItem,
		exec: ActiveExecution,
		startedAt: Date,
		durationMs: number,
		result: unknown,
	): Promise<void> {
		// The last progress report must land before the terminal write clears the claim token.
		await this.progressBatcher.flush();
		if (await this.handleAbortAfterCompletion(item, exec, startedAt, durationMs)) return;
		// The handler already settled its own row (deferred it): a terminal write would
		// be a guarded no-op, and announcing a completion would be a lie. Buffered
		// completions of the operation settle at this boundary as on a requeue.
		if (isWorkerDeferred(result)) {
			await this.terminalBatcher.flush(item.operationId ?? undefined);

			return;
		}
		const outcome = {
			workerId: item.workerId,
			execution: { status: "completed" as const, startedAt, completedAt: new Date(), durationMs },
		};
		if (item.operationId) {
			this.terminalBatcher.enqueue({
				kind: "completed",
				id: item.id,
				operationId: item.operationId,
				runnerId: this.runnerId,
				claimToken: item.claimToken ?? undefined,
				result: JSON.stringify(result ?? null),
				now: outcome.execution.completedAt,
				schedule: outcome,
			});
		} else {
			await workerJobRepository.complete(item.id, this.runnerId, JSON.stringify(result ?? null), item.claimToken ?? undefined, outcome);
		}
		realtimeService.broadcastToAdmins("worker:job:completed", {
			jobId: item.id,
			workerId: item.workerId,
			type: item.workerId,
		});
	}

	private async handleTaskFailure(
		item: WorkerItem,
		exec: ActiveExecution,
		startedAt: Date,
		durationMs: number,
		error: unknown,
	): Promise<void> {
		const errorMsg = errorMessage(error);
		const details = buildWorkerFailureDetails(error, item);
		await this.progressBatcher.flush();
		if (await this.handleAbortAfterCompletion(item, exec, startedAt, durationMs, errorMsg)) return;
		if (item.attempts < item.maxAttempts) {
			// A requeue is a terminal-kind boundary: earlier completions of this
			// operation must not share a transaction with it.
			await this.terminalBatcher.flush(item.operationId ?? undefined);
			const delayMs = computePluginJobRetryDelay({
				attempts: item.attempts,
				backoffType: item.backoffType,
				backoffDelayMs: item.backoffDelayMs,
			});
			const runAt = new Date(Date.now() + delayMs);
			this.logger.warn("Worker task failed, scheduling retry", {
				workerId: item.workerId,
				taskId: item.id,
				attempt: item.attempts,
				maxAttempts: item.maxAttempts,
				retryAt: runAt.toISOString(),
				error,
			});
			await workerJobRepository.retry(item.id, this.runnerId, runAt, errorMsg, item.claimToken ?? undefined);
		} else {
			this.logger.error("Worker task permanently failed", error, {
				workerId: item.workerId,
				taskId: item.id,
				attempt: item.attempts,
			});
			const schedule: ScheduleFold = {
				workerId: item.workerId,
				execution: { status: "failed", startedAt, completedAt: new Date(), durationMs, error: errorMsg },
			};
			if (item.operationId) {
				this.terminalBatcher.enqueue({
					kind: "failed",
					id: item.id,
					operationId: item.operationId,
					runnerId: this.runnerId,
					claimToken: item.claimToken ?? undefined,
					error: errorMsg,
					details,
					now: schedule.execution.completedAt,
					schedule,
				});
			} else {
				await workerJobRepository.fail(item.id, this.runnerId, errorMsg, item.claimToken ?? undefined, {
					details,
					schedule,
					onCancelled: unprimeCancelledMetadataRefreshes,
				});
			}
			adminFailureNotificationService.notifyWorkerFailed(details);
			realtimeService.broadcastToAdmins("worker:job:failed", {
				jobId: item.id,
				workerId: item.workerId,
				type: item.workerId,
				errorCode: details.code,
			});
		}
	}

	private releaseSlot(jobId: string, exec: ActiveExecution): void {
		if (this.running.get(jobId) === exec) {
			this.running.delete(jobId);
			const cur = this.runningCountByWorker.get(exec.workerId);
			if (cur !== undefined) {
				// Drop the entry at zero: a worker id that never runs again would
				// otherwise stay in the map forever, and the resource allocator
				// reads this map on every monitoring tick.
				if (cur <= 1) this.runningCountByWorker.delete(exec.workerId);
				else this.runningCountByWorker.set(exec.workerId, cur - 1);
			}

			this.onSlotFreedCallback?.();

			// No other live execution of this operation can add to its batch.
			const operationId = exec.item.operationId;
			let hasOtherLiveExecution = false;
			if (operationId) {
				for (const other of this.running.values()) {
					if (other.item.operationId === operationId) {
						hasOtherLiveExecution = true;
						break;
					}
				}
			}
			if (operationId && !hasOtherLiveExecution) {
				detach(this.terminalBatcher.flush(operationId));
			}
		}
	}

	private clearTimers(exec: ActiveExecution): void {
		if (exec.timeoutTimer) clearTimeout(exec.timeoutTimer);

		if (exec.graceTimer) clearTimeout(exec.graceTimer);
	}

	/** Aborts a running execution and arms the grace timer that reclaims its slot if the handler ignores the abort. */
	private abortExecution(
		exec: ActiveExecution,
		jobId: string,
		reason: ExecutionAbortReason,
		message: string,
		forceReleaseReason: string,
	): void {
		this.clearTimers(exec);
		exec.abortReason = reason;
		const abortError = ABORT_ERRORS[reason];
		exec.controller.abort(new DomainError(abortError.category, message, { code: abortError.code, params: { reason } }));
		this.scheduleForceRelease(exec, jobId, forceReleaseReason);
	}

	/**
	 * Arm a safety-net timer that forcibly releases the slot if the handler
	 * ignores the abort signal.  Used after timeout and explicit cancel.
	 */
	private scheduleForceRelease(exec: ActiveExecution, jobId: string, reason: string): void {
		exec.graceTimer = setTimeout(() => {
			if (this.running.get(jobId) !== exec) return;

			this.logger.warn(`Worker task still running after ${reason}, forcing slot release`, {
				workerId: exec.workerId,
				taskId: jobId,
				graceMs: this.forceReleaseGraceMs,
			});
			// The row is still `running` while the finalize below is in flight; keep it
			// in the active set so the poll this release wakes, or a watchdog pass, cannot
			// recover and re-claim it for a second concurrent execution.
			this.finalizing.add(jobId);
			this.releaseSlot(jobId, exec);
			// The handler ignored its abort. Finalize the DB row now so recovery cannot
			// re-claim a still-`running` row and run the task a second time. Race the
			// row's own outcome only when the handler eventually settles.
			detach(this.finalizeAbandonedExecution(exec));
		}, this.forceReleaseGraceMs);
		exec.graceTimer.unref();
	}

	/**
	 * Marks the row of a handler that ignored its abort. `cancel` → cancelled,
	 * `timeout` → failed (a non-cooperative timeout must not be retried — the old
	 * handler may still be alive), `rescue`/`shutdown` → requeued. All repository
	 * mutations are guarded on `status='running'`, so a handler that settles first
	 * wins and this becomes a no-op.
	 */
	private async finalizeAbandonedExecution(exec: ActiveExecution): Promise<void> {
		const { id } = exec.item;
		const claimToken = exec.item.claimToken ?? undefined;
		try {
			// awaits: sequential — the progress batch must commit before the terminal write it belongs to.
			await this.progressBatcher.flush();
			await this.terminalBatcher.flush(exec.item.operationId ?? undefined);
			if (exec.abortReason === "cancel") {
				await workerJobRepository.cancelRunning(id, claimToken);

				return;
			}

			if (exec.abortReason === "timeout") {
				await this.failAbandonedExecution(exec, "Execution timed out and did not stop after the grace period");

				return;
			}

			if (exec.abortReason === "rescue" || exec.abortReason === "shutdown") {
				if (this.isRestartExhausted(exec.item)) {
					const message = `Requeued after ${exec.abortReason} with no attempts left`;
					this.logger.warn("Worker task exhausted its restart attempts during force-release", {
						workerId: exec.workerId,
						taskId: id,
						attempts: exec.item.attempts,
						maxAttempts: exec.item.maxAttempts,
						reason: exec.abortReason,
					});
					await this.failAbandonedExecution(exec, message);

					return;
				}

				await workerJobRepository.requeueRunning(id, this.runnerId, `Requeued after ${exec.abortReason} force-release`, claimToken);
			}
		} catch (error) {
			this.logger.warn("Failed to finalize an abandoned worker execution", {
				workerId: exec.workerId,
				taskId: id,
				error: errorMessage(error),
			});
		} finally {
			// The terminal write has landed (or failed): recovery may own the row again.
			this.finalizing.delete(id);
		}
	}

	/**
	 * Fails the row of an execution that can be neither retried nor requeued. When this call is the one that failed it, the run is recorded
	 * and administrators are notified, as for any other permanent failure.
	 */
	private async failAbandonedExecution(exec: ActiveExecution, message: string): Promise<void> {
		const completedAt = new Date();
		const details = buildAbandonedWorkerFailureDetails(exec.item, exec.abortReason);
		const failed = await workerJobRepository.fail(exec.item.id, this.runnerId, message, exec.item.claimToken ?? undefined, {
			details,
			schedule: {
				workerId: exec.workerId,
				execution: {
					status: "failed",
					startedAt: new Date(exec.startedAt),
					completedAt,
					durationMs: completedAt.getTime() - exec.startedAt,
					error: message,
				},
			},
			onCancelled: unprimeCancelledMetadataRefreshes,
		});
		if (!failed) return;

		adminFailureNotificationService.notifyWorkerFailed(details);
	}

	/**
	 * Handle the abort-reason dispatch shared between the success and catch
	 * paths of runExecution.  Returns `true` when the caller should skip
	 * its remaining branches (the abort was fully handled).
	 */
	private async handleAbortAfterCompletion(
		item: WorkerItem,
		exec: ActiveExecution,
		startedAt: Date,
		durationMs: number,
		errorMsg?: string,
	): Promise<boolean> {
		if (!exec.abortReason) return false;

		const reason = exec.abortReason;
		const controllerSignalAborted = exec.controller.signal.aborted;
		await this.terminalBatcher.flush(item.operationId ?? undefined);

		if (controllerSignalAborted && (reason === "rescue" || reason === "shutdown")) {
			if (this.isRestartExhausted(item)) {
				const message = `Requeued by ${reason} after ${item.attempts} of ${item.maxAttempts} attempts`;
				this.logger.warn("Worker task exhausted its restart attempts — failing instead of requeueing", {
					workerId: item.workerId,
					taskId: item.id,
					attempts: item.attempts,
					maxAttempts: item.maxAttempts,
					reason,
				});
				await this.failAbandonedExecution(exec, message);

				return true;
			}

			const note = errorMsg ? `Requeued by ${reason}: ${errorMsg}` : `Requeued by ${reason}`;
			await workerJobRepository.requeueRunning(item.id, this.runnerId, note, item.claimToken ?? undefined);

			return true;
		}

		if (controllerSignalAborted && reason === "cancel") {
			const execution: WorkerExecutionRecord = {
				status: "cancelled",
				startedAt,
				completedAt: new Date(),
				durationMs,
				...(errorMsg ? { error: errorMsg } : {}),
			};
			const cancelled = await cancelRunningWithSchedule(item.id, item.claimToken ?? undefined, { workerId: item.workerId, execution });
			// A force-release may have cancelled the row first. The handler path still owns
			// the stats record, so fall back to the best-effort write in that lost race.
			if (!cancelled) await this.recordScheduleExecution(item.workerId, execution);

			return true;
		}

		return false;
	}

	/** Only the capped workers lose a restart requeue once their attempts are spent. */
	private isRestartExhausted(item: WorkerItem): boolean {
		return RESTART_CAPPED_WORKER_IDS.has(item.workerId) && item.attempts >= item.maxAttempts;
	}

	/** Schedule bookkeeping must never decide the task outcome: the job row is
	 * already terminal (completed/failed/cancelled), so a failed schedule write
	 * only loses "last run" stats — it must not trigger a retry. */
	private async recordScheduleExecution(workerId: string, record: WorkerExecutionRecord): Promise<void> {
		try {
			await workerSchedulesRepository.updateExecution(workerId, record);
		} catch (error) {
			this.logger.warn("Worker schedule update failed — task result unaffected", { workerId, error: errorMessage(error) });
		}
	}

	/** In-memory executions plus force-released rows whose finalize write is still in flight. */
	getActiveJobIds(): string[] {
		return [...this.running.keys(), ...this.finalizing];
	}

	cancel(jobId: string): boolean {
		const exec = this.running.get(jobId);
		if (!exec) return false;

		this.abortExecution(exec, jobId, "cancel", "Cancelled by user or system", "cancel");

		return true;
	}

	cancelAllForWorker(workerId: string, options?: { requeue?: boolean }): number {
		let count = 0;
		const requeue = options?.requeue === true;
		for (const [jobId, exec] of this.running) {
			if (exec.workerId !== workerId) continue;

			// Without a force-release a handler that ignores the abort keeps the slot
			// forever (rescue included), wedging the worker at 0 free concurrency.
			this.abortExecution(
				exec,
				jobId,
				requeue ? "rescue" : "cancel",
				`Cancelled worker "${workerId}" by user or system`,
				requeue ? "rescue" : "cancel",
			);
			count++;
		}

		return count;
	}

	cancelAll(): void {
		for (const [jobId, exec] of this.running) {
			this.abortExecution(exec, jobId, "shutdown", "Worker engine shutting down", "shutdown");
		}
	}

	/**
	 * Waits for in-flight executions to settle, bounded by `timeoutMs` so a
	 * handler that ignores its abort signal cannot block shutdown (or a plugin
	 * uninstall) forever. When `workerIds` is given only those workers are
	 * awaited.
	 */
	async drain(timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS, workerIds?: readonly string[]): Promise<void> {
		// Intake stops first: pending outcomes are committed before the shutdown
		// deadline starts, and any outcome that settles during the drain is
		// committed again below.
		// awaits: sequential — progress commits before its terminal outcome.
		await this.progressBatcher.flush();
		await this.terminalBatcher.flush();
		const ids = workerIds ? new Set(workerIds) : null;
		const inflight: Array<Promise<void>> = [];
		for (const exec of this.running.values()) {
			if (ids && !ids.has(exec.workerId)) continue;
			inflight.push(exec.promise);
		}
		if (inflight.length > 0) {
			// Bounded: a handler that ignores the abort must not stall shutdown until the
			// global force-exit timer.
			await Promise.race([
				Promise.allSettled(inflight),
				new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, timeoutMs);
					timer.unref();
				}),
			]);
		}

		// awaits: sequential — claim the buffered outcomes before waiting on flushes a timer already started.
		await this.progressBatcher.flush();
		await this.terminalBatcher.flush();
		await Promise.allSettled(this.terminalBatcher.activeFlushes);
		// A flush that could not persist its outcomes re-queues them for a later
		// retry; the drain must not report success over outcomes still pending.
		const unpersistedOutcomes = this.terminalBatcher.pendingCount;
		if (unpersistedOutcomes > 0) {
			throw new DomainError("internal", "Worker terminal outcomes could not be persisted before drain completed", {
				code: "worker.terminal_flush_failed",
				params: { count: unpersistedOutcomes },
			});
		}
	}
}
