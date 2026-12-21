import { serverConfig } from "@/config/server/server.config";
import { MINUTE } from "@/config/server/server.constants";
import { systemResourcesService } from "@/config/system-resources.service";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { RecurringTimer } from "@/utils/async/recurring-timer.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { unprimeCancelledMetadataRefreshes } from "@/workers/utils/metadata-refresh-cancel.utils";

import { getWorkerRuntime } from "./worker.runtime";

// A 15 s poll gap is normal on a loaded slow box (SQLite checkpoint, GC) —
// scale the stall threshold with measured core speed.
function watchdogTimeoutMs() {
	return systemResourcesService.scaledTimeoutMs(15_000);
}

export class WorkerWatchdogService {
	readonly serviceName = "WorkerWatchdogService";
	readonly logger = createLogger("WorkerWatchdogService");

	// A function interval is re-read on every tick, so an administrator changing
	// the check period takes effect without rebuilding the timer.
	private readonly checkTimer = new RecurringTimer(
		() => this.checkHealth(),
		() => serverConfig.workers.scheduling.watchdogIntervalMs,
		(error) => this.logger.error("Worker watchdog health check failed", error),
	);
	private readonly recoveryTimer = new RecurringTimer(
		async () => {
			try {
				await this.recoverOrphaned();
			} catch {
				// Orphan recovery is fire-and-forget; failures are logged inside.
			}
			// Idle servers skip the 5 s check. A poll wedged while no job was running
			// must still be detected, so the always-on recovery tick covers that case.
			if (!this.hasActiveWork()) this.runHealthCheck();
		},
		MINUTE,
		(error) => this.logger.error("Worker watchdog recovery tick failed", error),
	);
	private getLastPollAtFn: () => number = () => Date.now();
	private isPollInFlightFn: (() => boolean) | undefined;
	private onStallDetectedFn: () => void = () => {
		// intentionally empty
	};
	private onEscalatedFn: () => void = () => {
		// intentionally empty
	};
	private runnerId: string | undefined;

	/** This process's runner id — enables foreign-runner crash recovery (single-instance). */
	setRunnerId(runnerId: string): void {
		this.runnerId = runnerId;
	}

	registerPolling(options: {
		getLastPollAt: () => number;
		onStallDetected: () => void;
		onEscalated?: () => void;
		/** Polling service hook: true while a poll is in flight (including a wedged one). */
		isPollInFlight?: () => boolean;
	}): void {
		this.getLastPollAtFn = options.getLastPollAt;
		this.onStallDetectedFn = options.onStallDetected;
		this.onEscalatedFn =
			options.onEscalated ??
			(() => {
				// intentionally empty
			});
		this.isPollInFlightFn = options.isPollInFlight;
	}

	/** No running job and no poll in flight means there is no stall to detect. */
	private hasActiveWork(): boolean {
		if (this.isPollInFlightFn?.() === true) return true;

		return getWorkerRuntime().pool.totalRunningCount > 0;
	}

	start(): void {
		if (this.checkTimer.running) return;

		this.checkTimer.start();
		// Periodically recover orphaned running jobs.
		this.recoveryTimer.start();

		this.logger.info("Worker watchdog started", { checkIntervalMs: serverConfig.workers.scheduling.watchdogIntervalMs });
	}

	stop(): void {
		this.checkTimer.stop();
		this.recoveryTimer.stop();

		this.logger.info("Worker watchdog stopped");
	}

	private consecutiveFailures = 0;
	private restarts = 0;
	/** Orphaned running jobs requeued by this process since it started (the rows themselves only keep the attempt count). */
	private recoveredJobs = 0;
	private lastRecoveredAt: Date | undefined;

	private checkHealth(): void {
		if (!this.hasActiveWork()) return;
		this.runHealthCheck();
	}

	private runHealthCheck(): void {
		const now = Date.now();
		const lastPollAt = this.getLastPollAtFn();
		const elapsed = now - lastPollAt;
		const timeout = watchdogTimeoutMs();
		const escalateAfterStalls = serverConfig.workers.scheduling.watchdogEscalateAfterStalls;

		if (elapsed > timeout) {
			this.consecutiveFailures++;
			this.restarts++;
			this.logger.warn("Worker polling stall detected, restarting polling cycle", {
				consecutiveFailures: this.consecutiveFailures,
				elapsedMs: elapsed,
				thresholdMs: timeout,
			});
			this.onStallDetectedFn();
			// Re-escalate every N consecutive stalls: a genuinely wedged poll loop
			// must keep getting nudged, not just once at the first threshold.
			if (this.consecutiveFailures >= escalateAfterStalls && this.consecutiveFailures % escalateAfterStalls === 0) {
				this.logger.error("Worker polling stalled repeatedly — escalating", {
					consecutiveFailures: this.consecutiveFailures,
					elapsedMs: elapsed,
					thresholdMs: timeout,
				});
				this.onEscalatedFn();
			}
		} else {
			this.consecutiveFailures = 0;
		}
	}

	async recoverOrphaned(): Promise<number> {
		try {
			const activeJobIds = getWorkerRuntime().pool.getActiveJobIds();
			const count = await workerJobRepository.recoverOrphanedRunning({
				excludeActiveIds: activeJobIds,
				...(this.runnerId ? { currentRunnerId: this.runnerId } : {}),
				onCancelled: unprimeCancelledMetadataRefreshes,
			});
			if (count > 0) {
				this.recoveredJobs += count;
				this.lastRecoveredAt = new Date();
				this.logger.warn("Recovered orphaned running worker jobs", { count });
			}

			return count;
		} catch (error) {
			this.logger.error("Failed to recover orphaned running jobs", error);

			return 0;
		}
	}

	getState() {
		const lastPollAt = this.getLastPollAtFn();

		return {
			consecutiveFailures: this.consecutiveFailures,
			elapsedSinceLastPollMs: Date.now() - lastPollAt,
			lastPollAt: new Date(lastPollAt).toISOString(),
			restarts: this.restarts,
			running: this.checkTimer.running,
			recoveredJobs: this.recoveredJobs,
			...(this.lastRecoveredAt ? { lastRecoveredAt: this.lastRecoveredAt.toISOString() } : {}),
		};
	}
}
