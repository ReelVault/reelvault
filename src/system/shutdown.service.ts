import { detach, PromiseTimeoutError, withTimeout } from "@/utils/async/promise.utils";
import { flushLogs, logger } from "@/utils/logging/logger.utils";

/** Default budget for one stop step; a later step must still get its turn. */
const DEFAULT_STEP_TIMEOUT_MS = 5_000;
/** Time reserved after the last step for the final log flush. */
const DEFAULT_LOG_FLUSH_BUDGET_MS = 5_000;
/** Headroom so the global fallback cannot race the last step's own deadline. */
const DEFAULT_GLOBAL_MARGIN_MS = 5_000;

export interface ShutdownOptions {
	/** Time reserved after the last step for flushing logs. */
	logFlushBudgetMs?: number | undefined;
	/** Extra headroom after every step budget, its fallback and the log flush. */
	marginMs?: number | undefined;
}

/**
 * The global deadline is the last resort, so it must outlast every step's own
 * budget (and its forceful fallback), the final log flush and a small margin.
 * A fixed value shorter than the sum can kill the process before the FFmpeg,
 * plugin and database steps have had their turn. Budgets stay summed even for
 * concurrent steps, so grouping never shrinks the global timer.
 */
export function shutdownDeadlineMs(steps: readonly ShutdownStep[], options: ShutdownOptions = {}): number {
	const stepBudgets = steps.reduce(
		(total, step) => total + (step.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS) + (step.onTimeout ? DEFAULT_STEP_TIMEOUT_MS : 0),
		0,
	);

	return stepBudgets + (options.logFlushBudgetMs ?? DEFAULT_LOG_FLUSH_BUDGET_MS) + (options.marginMs ?? DEFAULT_GLOBAL_MARGIN_MS);
}

/** Registered by index.ts once the real server is wired up. */
let activeShutdownHandler: Shutdown | undefined;

/**
 * Triggers the graceful shutdown path from application code (self-update
 * restart). Returns false when no handler is registered (tests, early boot).
 */
export function requestApplicationRestart(): boolean {
	if (!activeShutdownHandler) return false;

	const run = async (): Promise<void> => {
		try {
			await activeShutdownHandler?.shutdown("update-restart");
		} catch {
			// shutdown() already logs its own failures
		}
	};
	detach(run());

	return true;
}

/** Points `requestApplicationRestart` at the live Shutdown instance. */
export function setActiveShutdown(handler: Shutdown): void {
	activeShutdownHandler = handler;
}

/** True once a graceful shutdown (signal, fatal error or update restart) is under way. */
export function isShutdownInProgress(): boolean {
	return activeShutdownHandler?.inProgress ?? false;
}

/**
 * One stop step. Steps run in array order, so the array the composition root
 * passes is the shutdown order. A run of consecutive `concurrent` steps forms
 * one group whose members start together and must all settle before the next
 * step begins, so group boundaries keep the order the array declares.
 */
export interface ShutdownStep {
	readonly name: string;
	readonly message: string;
	readonly run: () => unknown;
	/** Per-step budget; the global shutdown timer is the last resort, not the first. */
	readonly timeoutMs?: number | undefined;
	/** Best-effort forceful fallback when the step misses its budget (e.g. abrupt HTTP stop). */
	readonly onTimeout?: (() => unknown) | undefined;
	/** Run together with neighbouring concurrent steps. Only for steps that stop their own timers/watchers and observe nothing about each other. */
	readonly concurrent?: boolean | undefined;
	/**
	 * When the step misses its budget, wait for it to settle before the next step starts instead of
	 * abandoning it. For steps whose late writes must land before later steps run (e.g. before the
	 * database closes). The step still counts as failed; the global deadline remains the backstop.
	 */
	readonly awaitSettleOnTimeout?: boolean | undefined;
}

/** One executed step's outcome; the caller reports a failure so a concurrent group logs them in step order. */
interface StepOutcome {
	readonly step: ShutdownStep;
	readonly timeoutMs: number;
	readonly failed: boolean;
	readonly error: unknown;
}

/**
 * Graceful shutdown: runs the stop steps in array order on SIGTERM/SIGINT, a
 * fatal error or a self-update restart (consecutive concurrent steps start
 * together and settle before the next step), and exits once they are done or
 * the timeout hits.
 */
export class Shutdown {
	private readonly steps: readonly ShutdownStep[];
	private readonly deadlineMs: number;
	private readonly logFlushBudgetMs: number;

	private isShuttingDown = false;
	private shutdownTimeout?: Timer | undefined;

	get inProgress(): boolean {
		return this.isShuttingDown;
	}

	constructor(steps: readonly ShutdownStep[], options: ShutdownOptions = {}) {
		this.steps = steps;
		this.deadlineMs = shutdownDeadlineMs(steps, options);
		this.logFlushBudgetMs = options.logFlushBudgetMs ?? DEFAULT_LOG_FLUSH_BUDGET_MS;
	}

	init() {
		const onSignal = (signal: string): void => {
			const runShutdown = async (): Promise<void> => {
				try {
					// A second Ctrl+C or SIGTERM during the graceful path means the operator wants out now.
					if (this.isShuttingDown && (signal === "SIGINT" || signal === "SIGTERM")) {
						logger.warn("Repeated shutdown signal, forcing exit", { signal });
						try {
							await withTimeout(flushLogs(), this.logFlushBudgetMs, "flush logs before forced exit");
						} catch (error) {
							logger.warn("Log flush before forced exit did not finish", {
								signal,
								timeoutMs: this.logFlushBudgetMs,
								errorName: error instanceof Error ? error.name : "UnknownError",
							});
						}
						process.exit(1);
					}

					await this.shutdown(signal);
				} catch (error) {
					logger.error("Shutdown failed", error);
				}
			};
			detach(runShutdown());
		};
		process.on("SIGTERM", () => onSignal("SIGTERM"));
		process.on("SIGINT", () => onSignal("SIGINT"));

		process.on("uncaughtException", (error) => {
			logger.fatal("Uncaught exception", error);
			onSignal("uncaughtException");
		});

		process.on("unhandledRejection", (reason, promise) => {
			logger.fatal("Unhandled rejection", reason, { hasPromise: Boolean(promise) });
			onSignal("unhandledRejection");
		});
	}

	/** One step with its own deadline, executed but not yet reported. */
	private async executeStep(step: ShutdownStep): Promise<StepOutcome> {
		logger.info(step.message);
		const timeoutMs = step.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
		let running: Promise<unknown> | undefined;

		try {
			running = Promise.resolve(step.run());
			await withTimeout(running, timeoutMs, `shutdown step ${step.name}`);

			return { step, timeoutMs, failed: false, error: undefined };
		} catch (error) {
			if (step.awaitSettleOnTimeout && error instanceof PromiseTimeoutError && running) {
				// The step is still reported as timed out, but later steps (and the database close)
				// must not start while its writes are still in flight. A late failure is swallowed
				// here: the timeout is already the reported failure.
				await running.catch(() => null);
			}

			return { step, timeoutMs, failed: true, error };
		}
	}

	/** One step with its own deadline; returns false when it failed or timed out. */
	private async runStep(step: ShutdownStep): Promise<boolean> {
		const outcome = await this.executeStep(step);
		if (outcome.failed) await this.reportStepFailure(step, outcome.error, outcome.timeoutMs);

		return !outcome.failed;
	}

	/** Starts every step in the group together, then reports failures in step order. Returns the failure count. */
	private async runConcurrentGroup(group: readonly ShutdownStep[]): Promise<number> {
		const outcomes = await Promise.all(group.map((step) => this.executeStep(step)));

		let failedSteps = 0;
		for (const outcome of outcomes) {
			if (!outcome.failed) continue;

			failedSteps++;
			await this.reportStepFailure(outcome.step, outcome.error, outcome.timeoutMs);
		}

		return failedSteps;
	}

	private async reportStepFailure(step: ShutdownStep, error: unknown, timeoutMs: number): Promise<void> {
		if (!(error instanceof PromiseTimeoutError)) {
			logger.error("Shutdown step failed", error, { step: step.name });

			return;
		}

		logger.error("Shutdown step timed out", error, { step: step.name, timeoutMs });
		if (!step.onTimeout) return;

		try {
			await withTimeout(Promise.resolve(step.onTimeout()), DEFAULT_STEP_TIMEOUT_MS, `shutdown step ${step.name} fallback`);
		} catch (fallbackError) {
			logger.error("Shutdown step fallback failed", fallbackError, { step: step.name });
		}
	}

	async shutdown(signal: string): Promise<void> {
		if (this.isShuttingDown) {
			logger.warn("Shutdown already in progress");

			return;
		}

		this.isShuttingDown = true;
		logger.info("Received shutdown signal", { signal });

		this.shutdownTimeout = setTimeout(() => {
			logger.error("Graceful shutdown timed out, forcing exit", undefined, { timeoutMs: this.deadlineMs });
			process.exit(1);
		}, this.deadlineMs);

		// A failing step is logged and skipped, so one broken service cannot keep the
		// database open or the logs unflushed. Each step has its own budget: a slow
		// HTTP drain must not consume the whole shutdown window and skip FFmpeg,
		// plugins and the database close.
		let failedSteps = 0;
		let concurrentGroup: ShutdownStep[] = [];
		for (const step of this.steps) {
			if (step.concurrent) {
				concurrentGroup.push(step);
				continue;
			}

			if (concurrentGroup.length > 0) {
				failedSteps += await this.runConcurrentGroup(concurrentGroup);
				concurrentGroup = [];
			}
			if (!(await this.runStep(step))) failedSteps++;
		}
		if (concurrentGroup.length > 0) failedSteps += await this.runConcurrentGroup(concurrentGroup);

		if (failedSteps === 0) logger.info("✅ Graceful shutdown completed");
		else logger.error("Graceful shutdown finished with failed steps", undefined, { failedSteps });

		// Flush before clearing the timeout: if the disk stalls, the timeout still forces the exit.
		await flushLogs();
		clearTimeout(this.shutdownTimeout);
		// A crash is a failure even when every graceful stop step succeeds:
		// Restart=on-failure units only restart a non-zero exit.
		const fatalSignal = signal === "uncaughtException" || signal === "unhandledRejection";
		const exitCode = failedSteps === 0 && !fatalSignal ? 0 : 1;
		process.exit(exitCode);
	}
}
