import { which } from "bun";

import { systemdNotify } from "@/config/env.config";
import { detachCatching, withTimeout } from "@/utils/async/promise.utils";
import { RecurringTimer } from "@/utils/async/recurring-timer.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

/** systemd sends these when the unit has `WatchdogSec=`; without them the integration is inert. */
const NOTIFY_SOCKET = systemdNotify.socketPath;
const WATCHDOG_USEC = Number.parseInt(systemdNotify.watchdogUsec ?? "", 10);

const SEND_TIMEOUT_MS = 2_000;
const MIN_WATCHDOG_INTERVAL_MS = 1_000;
const MAX_WATCHDOG_INTERVAL_MS = 30_000;

/** Half the configured watchdog window, bounded so a tiny unit value cannot spin. */
export function watchdogIntervalMs(watchdogUsec: number): number {
	if (!Number.isFinite(watchdogUsec) || watchdogUsec <= 0) return 0;

	return Math.min(MAX_WATCHDOG_INTERVAL_MS, Math.max(MIN_WATCHDOG_INTERVAL_MS, Math.floor(watchdogUsec / 2_000)));
}

/** Consecutive failed heartbeats tolerated before the watchdog gives up on itself. */
export const MAX_CONSECUTIVE_WATCHDOG_FAILURES = 3;

export interface SystemdWatchdogDependencies {
	socketPath?: string | undefined;
	watchdogUsec?: number | undefined;
	/** Overrides the interval derived from `watchdogUsec`; tests drive real ticks at millisecond scale. */
	intervalMs?: number | undefined;
	command?: string | undefined;
	/** Runs `systemd-notify` once; resolving means systemd accepted the message. */
	runNotify?: ((command: string, args: readonly string[]) => Promise<void>) | undefined;
}

/**
 * Interval after `failures` consecutive failed heartbeats: doubling, capped at the maximum
 * interval and at the configured watchdog window when one is given, so a backoff never
 * outlasts the window systemd would restart the unit in.
 */
export function watchdogBackoffMs(baseIntervalMs: number, failures: number, windowMs?: number): number {
	if (failures <= 0) return baseIntervalMs;

	let capMs = MAX_WATCHDOG_INTERVAL_MS;
	if (windowMs !== undefined && Number.isFinite(windowMs) && windowMs > 0) capMs = Math.min(capMs, windowMs);

	return Math.min(capMs, baseIntervalMs * 2 ** failures);
}

export async function runSystemdNotify(command: string, args: readonly string[]): Promise<void> {
	const process = Bun.spawn({ cmd: [command, ...args], stdout: "ignore", stderr: "ignore" });
	let exitCode: number | null;
	try {
		exitCode = await withTimeout(process.exited, SEND_TIMEOUT_MS, `systemd-notify ${args.join(" ")}`);
	} catch (error) {
		try {
			process.kill("SIGKILL");
		} catch {
			// Already exited.
		}

		throw error;
	}
	// `exited` resolves for failures too; a non-zero exit means systemd never
	// accepted the message, so it must count as a failed heartbeat.
	if (exitCode !== 0) {
		throw new DomainError("internal", `systemd-notify ${args.join(" ")} exited with code ${String(exitCode)}`, {
			params: { exitCode },
		});
	}
}

/**
 * Keeps a systemd `WatchdogSec=` window alive from the event loop.
 *
 * The heartbeat is sent by the same loop that serves HTTP and runs the worker
 * poller: a synchronous SQLite call or a blocked disk cannot send it, so
 * systemd restarts the unit instead of leaving a frozen process in place.
 * `systemd-notify` is used because Bun does not expose an `AF_UNIX` datagram
 * socket; the command is tiny and launched with both streams ignored.
 */
export class SystemdWatchdogService {
	readonly serviceName = "SystemdWatchdogService";
	readonly logger = createLogger("SystemdWatchdogService");

	private command: string | undefined;
	private readonly heartbeat: RecurringTimer;
	private armed = false;
	private sending: Promise<void> | undefined;
	private consecutiveFailures = 0;
	private readonly socketPath: string | undefined;
	private readonly watchdogUsec: number;
	private readonly baseIntervalMs: number;
	private readonly commandOverride: string | undefined;
	private readonly runNotify: (command: string, args: readonly string[]) => Promise<void>;

	constructor(dependencies: SystemdWatchdogDependencies = {}) {
		this.socketPath = dependencies.socketPath ?? NOTIFY_SOCKET;
		this.watchdogUsec = dependencies.watchdogUsec ?? WATCHDOG_USEC;
		this.baseIntervalMs = dependencies.intervalMs ?? watchdogIntervalMs(this.watchdogUsec);
		this.commandOverride = dependencies.command;
		this.runNotify = dependencies.runNotify ?? runSystemdNotify;
		this.heartbeat = new RecurringTimer(
			() => this.send(["--watchdog"]),
			() => watchdogBackoffMs(this.baseIntervalMs, this.consecutiveFailures, this.watchdogUsec / 1_000),
		);
	}

	get isArmed(): boolean {
		return this.armed;
	}

	start(): void {
		if (this.armed) return;
		if (!this.socketPath) return;

		if (this.baseIntervalMs === 0) {
			this.logger.info("systemd notify socket is present but WatchdogSec is not configured");

			return;
		}

		const command = this.commandOverride ?? which("systemd-notify");
		if (!command) {
			this.logger.warn("systemd watchdog requested but systemd-notify is not on PATH — watchdog stays off");

			return;
		}

		this.command = command;
		this.armed = true;
		this.consecutiveFailures = 0;
		detachCatching(this.send(["--ready"]));
		this.heartbeat.start();
		this.logger.info("systemd watchdog armed", { intervalMs: this.baseIntervalMs, watchdogUsec: this.watchdogUsec });
	}

	async stop(): Promise<void> {
		if (!this.armed) return;

		this.armed = false;
		this.clearTimer();

		await this.send(["--stopping"], true);
	}

	private async send(args: readonly string[], force = false): Promise<void> {
		if (!(force || this.armed)) return;
		const command = this.command;
		if (!command) return;

		// A forced send (--stopping on shutdown) waits out the heartbeat in flight
		// instead of being dropped behind it; an ordinary send keeps returning at
		// once so heartbeats never queue up behind each other.
		let inFlight = this.sending;
		while (inFlight) {
			if (!force) return;

			try {
				await inFlight;
			} catch {
				// The in-flight send already recorded its own failure.
			}
			inFlight = this.sending;
		}

		const sending = (async () => {
			try {
				await this.runNotify(command, args);
				this.consecutiveFailures = 0;
			} catch (error) {
				this.recordFailure(args, error);
			}
		})();
		this.sending = sending;
		try {
			await sending;
		} finally {
			if (this.sending === sending) this.sending = undefined;
		}
	}

	/**
	 * One failed heartbeat rarely means the notifier is broken — under load the
	 * 2 s send timeout fires while the server is healthy, and disabling then
	 * would make systemd restart it within the window. Only a streak of
	 * consecutive failures disables the watchdog (and logs, once); any success
	 * resets the streak, and the heartbeat interval backs off meanwhile.
	 */
	private recordFailure(args: readonly string[], error: unknown): void {
		if (!this.armed) return;

		this.consecutiveFailures += 1;
		if (this.consecutiveFailures >= MAX_CONSECUTIVE_WATCHDOG_FAILURES) {
			this.disable("systemd-notify failed repeatedly — watchdog disabled", {
				args,
				error,
				consecutiveFailures: this.consecutiveFailures,
			});

			return;
		}

		this.logger.debug("systemd-notify failed; watchdog stays armed", {
			args,
			error,
			consecutiveFailures: this.consecutiveFailures,
			maxConsecutiveFailures: MAX_CONSECUTIVE_WATCHDOG_FAILURES,
		});
	}

	private clearTimer(): void {
		this.heartbeat.stop();
	}

	private disable(reason: string, context: Record<string, unknown>): void {
		if (!this.armed) return;

		this.armed = false;
		this.clearTimer();
		this.logger.warn(reason, context);
	}
}

export const systemdWatchdogService = new SystemdWatchdogService();
