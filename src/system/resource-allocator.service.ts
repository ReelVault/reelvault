import { serverConfig } from "@/config/server/server.config";
import { HOUR, MINUTE } from "@/config/server/server.constants";
import { resourceMetricsRepository } from "@/repositories/admin/resource-metrics.repository";
import { serverRescueService } from "@/system/server-rescue.service";
import { detachCatching } from "@/utils/async/promise.utils";
import { RecurringTimer } from "@/utils/async/recurring-timer.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { readHostMetrics, readLoadAverage } from "./resource-allocator/host-metrics.reader";
import type {
	AlertDraft,
	ResourceAlert,
	ResourceMetricsReader,
	ResourceSnapshot,
	WorkerAllocation,
} from "./resource-allocator/resource-allocator.types";
import { calculatePressure, thresholdAlerts } from "./resource-allocator/thresholds.utils";
import { computeWorkerAllocation, workerConcurrencyCeiling } from "./resource-allocator/worker.allocator";

const METRICS_FLUSH_INTERVAL_MS = 25_000;
const ALERT_COOLDOWN_MS = 5 * MINUTE;
/** Keep the newest half when the bounded alert list fills up. */
const MAX_RECENT_ALERTS = 100;

export class ResourceAllocator {
	readonly serviceName = "ResourceAllocator";
	readonly logger = createLogger("ResourceAllocator");

	private currentSnapshot?: ResourceSnapshot | undefined;
	private recentAlerts: ResourceAlert[] = [];
	private readonly alertCooldowns = new Map<string, number>();
	private readonly monitorTimer = new RecurringTimer(
		async () => {
			try {
				await this.collectSnapshot();
			} catch (error) {
				this.logger.error("Resource snapshot failed", error);
			}
		},
		() => serverConfig.resources.monitoringIntervalMs,
	);
	private lastFlushAt = 0;
	private collecting = false;
	private isShutdown = false;
	private activeWorkersProvider?: (() => Record<string, number>) | undefined;
	private activeStreamsProvider?: (() => number) | undefined;
	private alertListener?: ((alert: ResourceAlert) => Promise<void> | void) | undefined;
	private readonly readMetrics: ResourceMetricsReader;

	/** `readMetrics` supplies the host readings; by default they come from the real CPU, memory and disk. */
	constructor(readMetrics: ResourceMetricsReader = readHostMetrics) {
		this.readMetrics = readMetrics;
	}

	registerActiveWorkersProvider(provider: () => Record<string, number>): void {
		this.activeWorkersProvider = provider;
	}

	registerActiveStreamsProvider(provider: () => number): void {
		this.activeStreamsProvider = provider;
	}

	/** Receives every raised alert: the admin notification and the admin-only realtime frame. */
	registerAlertListener(listener: (alert: ResourceAlert) => Promise<void> | void): void {
		this.alertListener = listener;
	}

	async initialize(): Promise<void> {
		if (!serverConfig.resources.monitoringEnabled) {
			this.logger.info("Resource monitoring disabled");

			return;
		}

		await this.collectSnapshot();
		// Shutdown may have begun while the first snapshot was being collected; starting the
		// monitor timer now would resurrect it after its own shutdown step (its ticks would
		// only bounce off the shutdown guard in collectSnapshot).
		if (this.hasShutdownBegun()) return;

		this.monitorTimer.start();
		this.logger.info("Resource allocator initialized", { intervalMs: serverConfig.resources.monitoringIntervalMs });
	}

	/** Re-arms sampling after the interval or the enabled flag changed, so the change applies without a restart. */
	rescheduleMonitoring(): void {
		if (this.isShutdown) return;

		this.monitorTimer.stop();
		if (!serverConfig.resources.monitoringEnabled) {
			this.logger.info("Resource monitoring disabled");

			return;
		}

		this.monitorTimer.start();
		this.logger.info("Resource monitoring rescheduled", { intervalMs: serverConfig.resources.monitoringIntervalMs });
	}

	async shutdown(): Promise<void> {
		this.isShutdown = true;
		this.monitorTimer.stop();

		await this.flushToDatabase(true);
		this.logger.info("Resource allocator shut down");
	}

	getCurrentSnapshot(): ResourceSnapshot | undefined {
		return this.currentSnapshot;
	}

	getRecentAlerts(): ResourceAlert[] {
		const cutoff = Date.now() - HOUR;

		return this.recentAlerts.filter((a) => a.timestamp > cutoff);
	}

	getWorkerAllocation(workerId: string): WorkerAllocation {
		// Server rescue outranks everything, including explicit admin concurrency:
		// when the server is drowning, background work stops. Playback workers are exempt.
		const rescueAllocation = serverRescueService.getRescueAllocation(workerId);
		if (rescueAllocation) return { workerId, requested: 0, ...rescueAllocation };

		return computeWorkerAllocation(workerId, this.currentSnapshot);
	}

	/** Absolute concurrency ceiling for a worker id (admin/plugin settings can never exceed it). */
	getWorkerConcurrencyCeiling(workerId: string): number {
		return workerConcurrencyCeiling(workerId);
	}

	/** The live shutdown flag, re-read after an await: `shutdown()` may have run while a collection was in flight. */
	private hasShutdownBegun(): boolean {
		return this.isShutdown;
	}

	private async collectSnapshot(): Promise<void> {
		if (this.collecting || this.isShutdown) return;

		this.collecting = true;
		try {
			const { cpuUsedPercent, memory, disk } = await this.readMetrics();
			// A snapshot collected after the allocator's shutdown step began must
			// not be written or turned into alerts.
			if (this.hasShutdownBegun()) return;

			const activeStreams = this.getActiveStreams();
			const workers = this.getActiveWorkers();
			const pressure = calculatePressure(cpuUsedPercent, memory.percent, disk.percent);
			const now = Date.now();

			this.currentSnapshot = {
				timestamp: now,
				cpu: { usedPercent: cpuUsedPercent, loadAvg: readLoadAverage() },
				memory,
				disk,
				pressure,
				activeStreams,
				workers,
			};

			// The cadence guard lives in flushToDatabase, so there is one clock read.
			await this.flushToDatabase(false);
			if (this.hasShutdownBegun()) return;

			for (const alert of thresholdAlerts(this.currentSnapshot)) this.createAlert(alert);
		} catch (error) {
			this.logger.error("Failed to collect resource snapshot", error);
		} finally {
			this.collecting = false;
		}
	}

	private getActiveStreams(): number {
		try {
			return this.activeStreamsProvider?.() ?? 0;
		} catch (error) {
			this.logger.warn("Active streams provider failed", { error });

			return 0;
		}
	}

	private getActiveWorkers(): Record<string, number> {
		try {
			return this.activeWorkersProvider?.() ?? {};
		} catch (error) {
			this.logger.warn("Active workers provider failed", { error });

			return {};
		}
	}

	private async flushToDatabase(force: boolean): Promise<void> {
		if (!this.currentSnapshot) return;

		if (!force && Date.now() - this.lastFlushAt < METRICS_FLUSH_INTERVAL_MS) return;

		try {
			const s = this.currentSnapshot;
			await resourceMetricsRepository.create({
				cpuUsedPercent: s.cpu.usedPercent,
				cpuLoadAvg1: s.cpu.loadAvg[0],
				cpuLoadAvg5: s.cpu.loadAvg[1],
				cpuLoadAvg15: s.cpu.loadAvg[2],
				memoryUsedMb: s.memory.usedMb,
				memoryTotalMb: s.memory.totalMb,
				memoryPercent: s.memory.percent,
				diskUsedGb: s.disk.usedGb,
				diskTotalGb: s.disk.totalGb,
				diskPercent: s.disk.percent,
				pressure: s.pressure,
				activeStreams: s.activeStreams,
				activeWorkers: s.workers,
			});
			this.lastFlushAt = Date.now();
		} catch (error) {
			this.logger.error("Failed to flush resource metrics", error);
		}
	}

	private createAlert(draft: AlertDraft): void {
		const now = Date.now();
		// Cooldown per type and severity: a warning must not hold back the critical alert that follows it.
		const cooldownKey = `${draft.type}:${draft.severity}`;
		const lastForKey = this.alertCooldowns.get(cooldownKey);
		if (lastForKey !== undefined && now - lastForKey < ALERT_COOLDOWN_MS) return;

		const alert: ResourceAlert = { timestamp: now, ...draft };
		this.recentAlerts.push(alert);
		this.alertCooldowns.set(cooldownKey, now);

		if (this.recentAlerts.length > MAX_RECENT_ALERTS) {
			const keep = Math.floor(MAX_RECENT_ALERTS / 2);
			this.recentAlerts = this.recentAlerts.slice(-keep);
		}

		this.publishAlert(alert);

		this.logger.warn(`Resource alert [${draft.severity}]`, { type: draft.type, code: draft.code, params: draft.params });
	}

	/** Fire-and-forget: a failing listener is logged, never thrown into the snapshot loop. */
	private publishAlert(alert: ResourceAlert): void {
		const listener = this.alertListener;
		if (!listener) return;

		detachCatching((async () => await listener(alert))(), (error) => this.logger.error("Failed to publish resource alert", error));
	}
}

export const resourceAllocator = new ResourceAllocator();
