import type { WorkerDefinition } from "@reelvault/sdk/common";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { resourceAllocator } from "@/system/resource-allocator.service";
import { serverRescueService } from "@/system/server-rescue.service";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { ensureTaskTriggerIds } from "@/workers/utils/worker-policy.utils";

/**
 * The retry defaults of a definition: its own values, else the server's. The registry is the one place
 * that applies them; the queue reads the registered definition, which already carries them.
 */
export function resolveRetryDefaults(definition: Pick<WorkerDefinition, "attempts" | "backoff">): {
	attempts: number;
	backoff: NonNullable<WorkerDefinition["backoff"]>;
} {
	return {
		attempts: Math.max(1, definition.attempts ?? serverConfig.workers.scheduling.defaultAttempts),
		backoff: definition.backoff ?? serverConfig.workers.scheduling.defaultBackoff,
	};
}

export class WorkerRegistryService {
	readonly serviceName = "WorkerRegistryService";
	readonly logger = createLogger("WorkerRegistryService");

	private readonly definitions = new Map<string, WorkerDefinition>();

	register<TData = unknown, TResult = unknown>(definition: WorkerDefinition<TData, TResult>): void {
		if (this.definitions.has(definition.id)) {
			throw new DomainError("conflict", `Worker "${definition.id}" is already registered`, { code: "worker.already_registered" });
		}

		this.definitions.set(definition.id, this.normalizeDefinition(definition));
		this.logger.debug("Worker registered", { id: definition.id, category: definition.category });
	}

	unregister(workerId: string): boolean {
		return this.definitions.delete(workerId);
	}

	get(workerId: string): WorkerDefinition | undefined {
		return this.definitions.get(workerId);
	}

	has(workerId: string): boolean {
		return this.definitions.has(workerId);
	}

	getAll(): WorkerDefinition[] {
		return [...this.definitions.values()];
	}

	get size(): number {
		return this.definitions.size;
	}

	private normalizeDefinition<TData, TResult>(
		definition: WorkerDefinition<TData, TResult>,
	): WorkerDefinition<TData, TResult> & Required<Pick<WorkerDefinition<TData, TResult>, "concurrency" | "timeoutMs">> {
		return {
			...definition,
			// Delegated, not spread: definitions built by `createWorkerDefinition` expose these as getters over live
			// settings, so a spread would freeze the values seen at registration (a renamed worker keeps its old name).
			get name() {
				return definition.name;
			},
			get description() {
				return definition.description;
			},
			get category() {
				return definition.category;
			},
			get defaultPriority() {
				return definition.defaultPriority;
			},
			get removeOnComplete() {
				return definition.removeOnComplete;
			},
			get removeOnFail() {
				return definition.removeOnFail;
			},
			get defaultTriggers() {
				return ensureTaskTriggerIds(definition.defaultTriggers);
			},
			get schedule() {
				return definition.schedule;
			},
			get concurrency() {
				// Server rescue overrides even explicitly configured concurrency (fixed
				// definitions like library-scan hardcode concurrency > 0); playback
				// workers are exempt and fall through to the normal path.
				const rescueAllocation = serverRescueService.getRescueAllocation(definition.id);
				if (rescueAllocation) return rescueAllocation.allocated;

				const val = definition.concurrency;
				// Clamp explicit/admin concurrency to the absolute ceiling — otherwise a
				// value above WORKER_MAX_CONCURRENCY bypassed the allocator entirely.
				if (val !== undefined && val > 0) return Math.min(val, resourceAllocator.getWorkerConcurrencyCeiling(definition.id));

				return resourceAllocator.getWorkerAllocation(definition.id).allocated;
			},
			get timeoutMs() {
				// Wall-clock budgets need headroom on slow single cores — a 10-minute
				// image batch that fits a modern CPU can time out spuriously on
				// E5/RPi-class hardware. Fast boxes keep the base unchanged.
				return systemResourcesService.scaledTimeoutMs(
					Math.max(1, definition.timeoutMs ?? serverConfig.workers.scheduling.defaultTimeoutMs),
				);
			},
			get attempts() {
				return resolveRetryDefaults(definition).attempts;
			},
			get backoff() {
				return resolveRetryDefaults(definition).backoff;
			},
		};
	}
}
