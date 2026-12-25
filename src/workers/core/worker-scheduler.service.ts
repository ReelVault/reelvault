import type {
	TaskLastExecution,
	TaskTrigger,
	WorkerCategory,
	WorkerCategoryRunResponse,
	WorkerDefinition,
	WorkerQueueStats,
	WorkerSummary,
} from "@reelvault/sdk/common";

import { serverConfig } from "@/config/server/server.config";
import { MINUTE } from "@/config/server/server.constants";
import { systemResourcesService } from "@/config/system-resources.service";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { workerSchedulesRepository } from "@/repositories/workers/worker-schedules.repository";
import { backupAlertService } from "@/services/admin/database/backup-alert.service";
import { databaseBackupService } from "@/services/admin/database/database-backup.service";
import { detachCatching, mapConcurrent } from "@/utils/async/promise.utils";
import { RecurringTimer } from "@/utils/async/recurring-timer.utils";
import { DomainError, publicStoredErrorCode } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { pickDefined } from "@/utils/types/type.utils";
import { clearPrimedForCancelledPending } from "@/workers/utils/metadata-refresh-cancel.utils";
import { computeNextRunAt, ensureTaskTriggerIds, normalizeTaskTriggers, parseTimeOfDay } from "@/workers/utils/worker-policy.utils";
import { applyStats } from "@/workers/utils/worker-stats.mapper";

import { attachedToOperation, enqueueWithOperation } from "./worker-operation.service";
import { getWorkerRuntime } from "./worker.runtime";

function defaultConcurrency(def: WorkerDefinition): number {
	return def.concurrency ?? 1;
}

function defaultTimeoutMs(def: WorkerDefinition): number {
	return def.timeoutMs ?? serverConfig.workers.scheduling.defaultTimeoutMs;
}

function emptyWorkerStats(def: WorkerDefinition): WorkerQueueStats {
	return {
		workerId: def.id,
		concurrency: defaultConcurrency(def),
		timeoutMs: defaultTimeoutMs(def),
		waiting: 0,
		active: 0,
		completed: 0,
		failed: 0,
	};
}

export class WorkerSchedulerService {
	readonly serviceName = "WorkerSchedulerService";
	readonly logger = createLogger("WorkerSchedulerService");

	private readonly customTriggers = new Map<string, TaskTrigger[]>();
	/** Workers whose startup trigger has not been enqueued yet — retried on the next pass. */
	private readonly startupRetryWorkers = new Set<string>();
	private lastEvaluatedAt?: Date | undefined;
	private hasRunStartupTriggers = false;
	private isEvaluating = false;
	private firstPass: Promise<void> | null = null;
	private readonly checkTimer = new RecurringTimer(
		() => this.evaluateTriggers(),
		MINUTE,
		(error) => this.logger.error("Error evaluating scheduled triggers", error),
	);

	async init(): Promise<void> {
		this.logger.info("Initializing worker scheduler service...");
		try {
			const persisted = await workerSchedulesRepository.getAllTriggers();
			for (const [workerId, override] of persisted.entries()) {
				// A telemetry-only row stores `triggers: []` with the flag off; it
				// must keep falling back to the definition defaults.
				if (override.hasTriggerOverride) this.customTriggers.set(workerId, override.triggers);
			}
		} catch (error) {
			this.logger.error("Failed to load persisted worker triggers", error);
		}

		// Seed backup staleness from the newest valid copy on disk, so an alert does
		// not stay silent until the first backup run after a restart. Verifying the
		// newest backup hashes it (hundreds of MB), so it runs detached: `listen` must
		// not wait on it. A staleness check before it lands sees no heartbeat and
		// stays quiet; the next minute tick checks again.
		detachCatching(databaseBackupService.seedHeartbeatFromDisk(), (error) =>
			this.logger.warn("Could not seed backup heartbeat from disk", { error }),
		);

		this.checkTimer.start();
	}

	/**
	 * Runs the first trigger pass once the HTTP listener is up: startup-trigger
	 * enqueues and deadline arming are background work no request waits on, so
	 * they must not hold `listen`. The pass serializes with the minute timer and
	 * keeps its retry sets; an enqueue that fails still lands in
	 * `startupRetryWorkers` and the next tick retries it. A failure of the pass
	 * itself is logged here, and the minute timer runs the next one. Returns the
	 * pass's promise (shutdown drains it through `settle`).
	 */
	startAfterListen(now: Date = new Date()): Promise<void> {
		if (this.firstPass) return this.firstPass;

		this.firstPass = this.runFirstPass(now);

		return this.firstPass;
	}

	private async runFirstPass(now: Date): Promise<void> {
		try {
			await this.evaluateTriggers(now);
		} catch (error) {
			this.logger.error("First worker trigger pass failed", error);
		} finally {
			this.firstPass = null;
		}
	}

	/** Resolves once the post-listen first pass (if any) has finished writing; shutdown drains it before the database closes. */
	async settle(): Promise<void> {
		await this.firstPass;
	}

	dispose(): void {
		this.checkTimer.stop();
	}

	async evaluateTriggers(now: Date = new Date()): Promise<void> {
		// Serialize passes: a long evaluation that spans a minute boundary must not
		// overlap the next tick (duplicate enqueues / orphaned operations).
		if (this.isEvaluating) return;

		this.isEvaluating = true;
		try {
			await this.evaluateTriggersInternal(now);
		} finally {
			this.isEvaluating = false;
		}
	}

	private async evaluateTriggersInternal(now: Date): Promise<void> {
		const currentMinute = Math.floor(now.getTime() / MINUTE);
		const previousMinute = this.lastEvaluatedAt ? Math.floor(this.lastEvaluatedAt.getTime() / MINUTE) : currentMinute;
		const isStartup = !this.hasRunStartupTriggers;
		const isRetryingStartup = this.startupRetryWorkers.size > 0;
		// A retry pass may run within the same minute as the failed one, so it
		// bypasses the once-per-minute guard.
		if (!(isStartup || isRetryingStartup) && currentMinute <= previousMinute) return;

		this.lastEvaluatedAt = now;

		const definitions = getWorkerRuntime().registry.getAll();
		// One snapshot per pass. A paused worker (isEnabled = false) fires nothing, startup included.
		const scheduleRows = await workerSchedulesRepository.getAllScheduleDeadlines();
		const isPaused = (workerId: string) => scheduleRows.get(workerId)?.isEnabled === false;

		if (isStartup || isRetryingStartup) {
			await this.runStartupTriggers(definitions, isStartup, isPaused, currentMinute);
			// Marked only once the startup triggers ran: a pass that throws earlier
			// (for example reading the schedule rows) retries them on the next tick.
			this.hasRunStartupTriggers = true;
		}

		// Deadline-based scheduling: every worker carries a persisted nextRunAt.
		// A deadline missed during downtime fires exactly once here (no minute
		// replay, no flood), then advances past `now`. Deadlines are armed and
		// advanced in one batched write after the loop instead of one per worker.
		const deadlineUpdates: Array<{ workerId: string; nextRunAt: Date | null }> = [];
		const dueWorkers: Array<{ def: WorkerDefinition; dedupeKey: string }> = [];
		for (const def of definitions) {
			if (isPaused(def.id)) continue;

			const row = scheduleRows.get(def.id);

			const due = row?.nextRunAt ?? null;
			if (due === null) {
				// First pass for this worker — arm the deadline without firing.
				// Trigger-less workers compute null every tick; writing that null
				// back would bump updatedAt forever for no state change.
				const nextRunAt = this.nextRunFor(def, now);
				if (nextRunAt !== null) deadlineUpdates.push({ workerId: def.id, nextRunAt });

				continue;
			}

			if (due.getTime() > now.getTime()) continue;

			this.logger.debug("Triggering scheduled worker", { workerId: def.id, dueAt: due.toISOString() });
			// Keyed by worker: a run that outlives its interval must not accumulate
			// one duplicate per missed deadline.
			dueWorkers.push({ def, dedupeKey: `schedule:${def.id}` });
		}

		// The due workers are enqueued side by side: each one costs a dedupe
		// lookup and an operation + job insert, and running them one after
		// another delayed the last worker by the whole sum.
		const queued = await mapConcurrent(
			dueWorkers,
			systemResourcesService.getIoConcurrency(),
			async (entry) =>
				await this.enqueueScheduled(entry.def.id, entry.dedupeKey, entry.def.schedule?.data, entry.def.schedule?.operationId),
		);

		for (const [index, entry] of dueWorkers.entries()) {
			// Keep the deadline due when the enqueue failed: advancing it would
			// silently skip the whole period with only a warning in the log.
			if (!queued[index]) continue;

			deadlineUpdates.push({ workerId: entry.def.id, nextRunAt: this.nextRunFor(entry.def, now) });
		}

		await Promise.all([
			workerSchedulesRepository.setNextRunAtMany(deadlineUpdates),
			this.checkBackupStale(now, scheduleRows.get("database-backup")?.isEnabled !== false),
		]);
	}

	/**
	 * Runs every startup trigger on the first pass and only the failed ones on
	 * later passes; a successful startup is never rerun.
	 */
	private async runStartupTriggers(
		definitions: WorkerDefinition[],
		isStartup: boolean,
		isPaused: (workerId: string) => boolean,
		currentMinute: number,
	): Promise<void> {
		for (const workerId of this.startupRetryWorkers) {
			if (!definitions.some((def) => def.id === workerId)) this.startupRetryWorkers.delete(workerId);
		}

		const startupWorkers = definitions.filter((def) => {
			if (isPaused(def.id)) return false;
			if (isStartup) return this.getTriggersForWorker(def.id).some((t) => t.type === "startup");

			return this.startupRetryWorkers.has(def.id);
		});

		await mapConcurrent(startupWorkers, systemResourcesService.getIoConcurrency(), async (def) => {
			this.logger.info("Triggering worker on startup", { workerId: def.id });
			const queued = await this.enqueueScheduled(def.id, `startup:${currentMinute}`, def.schedule?.data);
			if (queued) this.startupRetryWorkers.delete(def.id);
			else this.startupRetryWorkers.add(def.id);
		});
	}

	/** One cheap check per minute; the alert itself deduplicates across ticks. */
	private async checkBackupStale(now: Date, isEnabled: boolean): Promise<void> {
		if (!isEnabled) return;
		try {
			await backupAlertService.checkStale(now, this.getTriggersForWorker("database-backup"));
		} catch (error) {
			this.logger.warn("Backup staleness check failed", { error });
		}
	}

	/** Returns true when the trigger is handled (enqueued or already active) and false on failure. */
	private async enqueueScheduled(workerId: string, dedupeKey: string, data: unknown = {}, operationId?: string): Promise<boolean> {
		try {
			// A dedupe hit inserts nothing; creating the operation first would leave a
			// phantom "pending" operation with zero jobs. Pre-check the active job.
			if (!operationId) {
				const existing = await getWorkerRuntime().queue.findActive(workerId, dedupeKey);
				if (existing) return true;
			}

			// The pre-check above is only an optimization: another path can insert the
			// same dedupe key before this enqueue lands. Drop the freshly created
			// operation when the job attached to the winner's row instead.
			await enqueueWithOperation(
				{ type: workerId, reference: { type: "worker", id: workerId } },
				(opId, intakeOptions) => getWorkerRuntime().queue.enqueue(workerId, data, { dedupeKey, operationId: opId }, intakeOptions),
				{ operationId, isAttached: attachedToOperation },
			);

			return true;
		} catch (error) {
			this.logger.warn("Could not enqueue scheduled worker task — the deadline stays due for a retry", { workerId, dedupeKey, error });

			return false;
		}
	}

	/** The next deadline of a worker's effective triggers, counted from `from`. */
	private nextRunFor(def: WorkerDefinition, from: Date): Date | null {
		return computeNextRunAt(this.getTriggersForWorker(def.id), def.schedule?.cron, from);
	}

	getTriggersForWorker(workerId: string): TaskTrigger[] {
		// Only a stored override sets an entry, and an override may be empty: that
		// is how an administrator clears every trigger.
		const custom = this.customTriggers.get(workerId);
		if (custom) return ensureTaskTriggerIds(custom) ?? [];

		const def = getWorkerRuntime().registry.get(workerId);

		return ensureTaskTriggerIds(def?.defaultTriggers) ?? [];
	}

	async updateWorkerTriggers(workerId: string, triggers: TaskTrigger[]): Promise<TaskTrigger[]> {
		if (!getWorkerRuntime().registry.has(workerId)) {
			throw new DomainError("not_found", `Worker "${workerId}" was not found`, { code: "worker.not_found" });
		}

		for (const [index, trigger] of triggers.entries()) {
			this.validateTrigger(trigger, workerId, index);
		}

		const normalizedTriggers = normalizeTaskTriggers(triggers, new Set<string>()).triggers;
		await workerSchedulesRepository.setTriggers(workerId, normalizedTriggers);
		this.customTriggers.set(workerId, normalizedTriggers);
		const def = getWorkerRuntime().registry.get(workerId);
		await workerSchedulesRepository.setNextRunAt(workerId, computeNextRunAt(normalizedTriggers, def?.schedule?.cron, new Date()));
		this.logger.info("Updated worker triggers", { workerId, triggerCount: normalizedTriggers.length });

		return normalizedTriggers;
	}

	/**
	 * Pauses or resumes the scheduled runs of one worker. A paused worker keeps its triggers and fires nothing
	 * automatically. Resuming re-arms the deadline from now, so the paused period is not replayed as a backlog.
	 */
	async setScheduleEnabled(workerId: string, enabled: boolean): Promise<{ workerId: string; enabled: boolean; nextRunAt: string | null }> {
		const def = getWorkerRuntime().registry.get(workerId);
		if (!def) throw new DomainError("not_found", `Worker "${workerId}" was not found`, { code: "worker.not_found" });

		await workerSchedulesRepository.setEnabled(workerId, enabled);
		this.logger.info(enabled ? "Worker schedule resumed" : "Worker schedule paused", { workerId });
		if (!enabled) return { workerId, enabled, nextRunAt: null };

		const nextRunAt = this.nextRunFor(def, new Date());
		await workerSchedulesRepository.setNextRunAt(workerId, nextRunAt);

		return { workerId, enabled, nextRunAt: nextRunAt?.toISOString() ?? null };
	}

	/** The pause state and next deadline of one worker's schedule; a worker without a stored schedule row is enabled. */
	async getScheduleState(workerId: string): Promise<{ workerId: string; enabled: boolean; nextRunAt: string | null }> {
		if (!getWorkerRuntime().registry.has(workerId)) {
			throw new DomainError("not_found", `Worker "${workerId}" was not found`, { code: "worker.not_found" });
		}

		const row = await workerSchedulesRepository.getSchedule(workerId);

		return { workerId, enabled: row?.isEnabled ?? true, nextRunAt: row?.nextRunAt?.toISOString() ?? null };
	}

	async runWorkerManually(workerId: string, data: unknown = {}): Promise<{ success: true; jobId: string; operationId?: string }> {
		const def = getWorkerRuntime().registry.get(workerId);
		if (!def) throw new DomainError("not_found", `Worker "${workerId}" was not found`, { code: "worker.not_found" });

		const active = await getWorkerRuntime().queue.findActive(workerId, `manual:${workerId}`);
		if (active) {
			throw new DomainError("conflict", `Worker "${workerId}" already has a pending or running manual task`, {
				code: "worker.manual_task_active",
			});
		}

		// A failed enqueue must not leave a dangling operation behind. A dedupe hit
		// (another request won the race after the pre-check) returns the existing row
		// with its own operation, so drop the freshly created one.
		const { operationId, result: job } = await enqueueWithOperation(
			{ type: workerId, reference: { type: "worker", id: workerId } },
			(opId, intakeOptions) =>
				getWorkerRuntime().queue.enqueue(
					workerId,
					data,
					{
						dedupeKey: `manual:${workerId}`,
						// Negative = highest priority (claim sorts ascending).
						priority: -10,
						operationId: opId,
					},
					intakeOptions,
				),
			{ isAttached: attachedToOperation },
		);

		return { success: true, jobId: job.id, operationId };
	}

	/**
	 * Runs every registered worker of a category side by side. A worker that
	 * already has a pending/running manual task is skipped (per-worker dedupe),
	 * so pressing "run category" twice never duplicates work.
	 */
	async runWorkerCategoryManually(category: WorkerCategory): Promise<WorkerCategoryRunResponse> {
		const members = getWorkerRuntime()
			.registry.getAll()
			.filter((def) => (def.category ?? "application") === category)
			.toSorted((a, b) => a.id.localeCompare(b.id));

		// Each manual enqueue is independent (its own operation and job insert in
		// its own transaction, keyed by a per-worker dedupe key), so the members
		// enqueue side by side like the due workers above. The mapper never
		// throws — failures become skipped outcomes — and mapConcurrent keeps
		// results index-aligned, so started/skipped stay in member order.
		const outcomes = await mapConcurrent(members, systemResourcesService.getIoConcurrency(), async (def) => {
			try {
				const result = await this.runWorkerManually(def.id);

				return { started: { workerId: def.id, jobId: result.jobId } };
			} catch (error) {
				if (error instanceof DomainError && error.category === "conflict") {
					return { skipped: { workerId: def.id, reason: "already_pending_or_running" } };
				}

				this.logger.warn("Category run: enqueue failed", { workerId: def.id, category, error });

				return { skipped: { workerId: def.id, reason: "enqueue_failed" } };
			}
		});

		const started: Array<{ workerId: string; jobId: string }> = [];
		const skipped: Array<{ workerId: string; reason: string }> = [];
		for (const outcome of outcomes) {
			if ("started" in outcome) started.push(outcome.started);
			else skipped.push(outcome.skipped);
		}

		this.logger.info("Manual category run", { category, started: started.length, skipped: skipped.length });

		return { success: true, started, skipped };
	}

	async cancelWorker(workerId: string): Promise<{ success: true; cancelledCount: number }> {
		if (!getWorkerRuntime().registry.has(workerId)) {
			throw new DomainError("not_found", `Worker "${workerId}" was not found`, { code: "worker.not_found" });
		}

		// Stops in-memory executions; the DB counts below are the reported total.
		// Adding this count would double-count every running job (same row, two views).
		getWorkerRuntime().pool.cancelAllForWorker(workerId);
		const [pendingCount, runningDbCount] = await Promise.all([
			getWorkerRuntime().queue.cancelAllPending(workerId),
			workerJobRepository.cancelAllRunning(workerId),
		]);
		clearPrimedForCancelledPending(workerId);

		return { success: true, cancelledCount: pendingCount + runningDbCount };
	}

	async listWorkerSummaries(): Promise<WorkerSummary[]> {
		const definitions = getWorkerRuntime().registry.getAll();
		const [statsRows, allSchedules] = await Promise.all([workerJobRepository.getStats(), workerSchedulesRepository.getAllSchedules()]);
		const statsMap = new Map<string, WorkerQueueStats>();

		for (const def of definitions) {
			statsMap.set(def.id, emptyWorkerStats(def));
		}

		for (const row of statsRows) {
			const stats = statsMap.get(row.workerId);
			if (stats) applyStats(stats, row);
		}

		const summaries: WorkerSummary[] = [];
		for (const def of definitions) {
			const triggers = this.getTriggersForWorker(def.id);
			const scheduleRow = allSchedules.get(def.id);

			let lastExecution: TaskLastExecution | undefined;
			if (scheduleRow?.lastRunAt) {
				lastExecution = {
					startedAt: scheduleRow.lastRunAt.toISOString(),
					status: scheduleRow.lastStatus ?? "completed",
					...pickDefined({
						completedAt: scheduleRow.lastCompletedAt?.toISOString(),
						durationMs: scheduleRow.lastDurationMs ?? undefined,
						error: publicStoredErrorCode(scheduleRow.lastError, "worker.execution_failed"),
					}),
				};
			}

			summaries.push({
				id: def.id,
				name: def.name ?? def.id,
				category: def.category ?? "application",
				concurrency: defaultConcurrency(def),
				timeoutMs: defaultTimeoutMs(def),
				stats: statsMap.get(def.id) ?? emptyWorkerStats(def),
				triggers,
				scheduleEnabled: scheduleRow?.isEnabled ?? true,
				...pickDefined({
					description: def.description,
					lastExecution,
					// A paused schedule shows no next run: its stored deadline never fires.
					nextRunAt: scheduleRow?.isEnabled === false ? undefined : scheduleRow?.nextRunAt?.toISOString(),
				}),
			});
		}

		return summaries;
	}

	private validateTrigger(trigger: TaskTrigger, workerId: string, index: number): void {
		if ((trigger.type === "daily" || trigger.type === "weekly") && parseTimeOfDay(trigger.timeOfDay) === null) {
			throw new DomainError("validation", `Worker "${workerId}" trigger[${index}] (${trigger.type}) requires valid "timeOfDay" (HH:MM)`, {
				code: "worker.schedule_time_invalid",
			});
		}

		if (trigger.type === "weekly" && (trigger.dayOfWeek === undefined || trigger.dayOfWeek < 0 || trigger.dayOfWeek > 6)) {
			throw new DomainError("validation", `Worker "${workerId}" trigger[${index}] (weekly) requires valid "dayOfWeek" (0-6)`, {
				code: "worker.schedule_day_invalid",
			});
		}

		if (trigger.type === "interval" && (!trigger.intervalMinutes || trigger.intervalMinutes < 1)) {
			throw new DomainError("validation", `Worker "${workerId}" trigger[${index}] (interval) requires "intervalMinutes" >= 1`, {
				code: "worker.schedule_interval_invalid",
			});
		}
	}
}

export const workerSchedulerService = new WorkerSchedulerService();
