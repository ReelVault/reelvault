import { serverConfig } from "@/config/server/server.config";
import { MINUTE } from "@/config/server/server.constants";
import { type TrickplayGenerationResult, trickplayService } from "@/modules/trickplay/trickplay.service";
import type { WorkerItem } from "@/repositories/workers/worker-jobs.types";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { KeyedMutex } from "@/utils/async/concurrency.utils";
import { withDomainError } from "@/utils/errors/domain.errors";
import { anyAttachedToOperation, attachedToOperation, enqueueWithOperation } from "@/workers/core/worker-operation.service";
import { workerService } from "@/workers/worker.service";
import {
	createWorkerDefinition,
	withClaimPacing,
	WORKER_DEFERRED,
	type WorkerClaimPacing,
	type WorkerEnqueueOptions,
} from "@/workers/worker.types";

// ─── Worker Definition ────────────────────────────────────────────────────────

/**
 * Earliest time the next trickplay job may start. The handler arms it when a file
 * finishes; the claim path skips the worker until it passes, and jobs enqueued
 * during the cooldown are delayed by what remains, so the pacing never has to
 * sleep inside the (single) worker slot. In-memory on purpose: a restart starts
 * a fresh cooldown and re-arms the backlog once at boot.
 */
const trickplayClaimPacing: WorkerClaimPacing = {
	cooldownMs: () => serverConfig.trickplay.jobCooldownMs,
	pausedUntilMs: 0,
};

/** Skips an external condition caused: a later attempt may find storage or memory available. */
const RETRYABLE_SKIP_REASONS: ReadonlySet<NonNullable<TrickplayGenerationResult["skipped"]>> = new Set([
	"storage-budget",
	"storage-degraded",
	"memory-pressure",
]);

/** How long a skipped job waits before its next claim. */
const SKIP_RETRY_DELAY_MS = 5 * MINUTE;

/**
 * Claims a skipped job may spend retrying before it finishes as skipped
 * (11 retries, ~55 minutes at the delay above): a permanently full artifacts
 * volume stops retrying instead of keeping the backlog alive forever.
 *
 * The cap counts `attempts`, the same claim counter as the failure/restart
 * budget (`maxAttempts`, 2 for this worker). Deferrals spend it, so after the
 * first one a real failure is permanent, lease recovery may fail a running
 * attempt, and a shutdown during a real generation fails instead of requeueing
 * (trickplay is restart-capped). That is the accepted price of outlasting a
 * transient storage or memory condition.
 */
export const SKIP_RETRY_ATTEMPT_LIMIT = 12;

function isRetryableSkip(reason: TrickplayGenerationResult["skipped"]): reason is NonNullable<TrickplayGenerationResult["skipped"]> {
	return reason !== undefined && RETRYABLE_SKIP_REASONS.has(reason);
}

export const trickplayGenerateWorker = withClaimPacing(
	createWorkerDefinition<{ mediaFileId: string }>(
		"trickplay-generate",
		() => serverConfig.workers.definitions.trickplayGenerate,
		({ data, logger, signal, extendTimeout, taskId, attempt }) =>
			withDomainError(
				`Trickplay generation failed: ${data.mediaFileId}`,
				async () => {
					throwIfAborted(signal);
					const result = await trickplayService.generateForMediaFile(data.mediaFileId, signal, {
						// A healthy long file must not be killed by the fixed stall timeout;
						// every completed frame or sprite proves the task is still moving.
						onProgress: () => extendTimeout(10 * MINUTE),
					});
					if (result.skipped === "storage-degraded") {
						logger.warn("Trickplay generation skipped: storage is degraded", { mediaFileId: data.mediaFileId });
					} else if (result.skipped && result.skipped !== "storage-budget") {
						logger.info("Trickplay generation skipped", { mediaFileId: data.mediaFileId, reason: result.skipped });
					} else if (result.skipped === undefined) {
						logger.info("Trickplay generation finished", { ...result });
					}
					// Storage-budget skips are reported once per window by the generator.

					if (result.skipped === undefined) {
						// The cooldown spaces ffmpeg runs: a skip did no work, so it must not
						// pace the next claim (a full volume used to grind the backlog at one
						// no-op job per cooldown).
						const cooldownMs = serverConfig.trickplay.jobCooldownMs;
						if (cooldownMs > 0) trickplayClaimPacing.pausedUntilMs = Date.now() + cooldownMs;

						return result;
					}

					if (isRetryableSkip(result.skipped) && attempt < SKIP_RETRY_ATTEMPT_LIMIT) {
						// The condition is external, so the job goes back to the queue with a
						// later run time instead of finishing: once storage or memory frees,
						// the next claim generates the file with no admin pass. This spends
						// an attempt from the shared failure/restart budget (see the cap).
						const deferred = await workerJobRepository.deferRunning(
							taskId,
							attempt,
							new Date(Date.now() + SKIP_RETRY_DELAY_MS),
							`Trickplay generation deferred: ${result.skipped}`,
						);
						// Tells the pool the row already left `running`: no terminal write, no
						// completion announcement for a job that is waiting again.
						if (deferred) return WORKER_DEFERRED;
					}

					return result;
				},
				"trickplay.generation_failed",
			),
	),
	trickplayClaimPacing,
);

// ─── Enqueue Functions ────────────────────────────────────────────────────────

/** A real worker operation, so the admin UI can poll exactly what the route returned. */
export async function enqueueTrickplayGeneration(mediaFileId: string, options: WorkerEnqueueOptions = {}) {
	const { result } = await enqueueWithOperation(
		{ type: trickplayGenerateWorker.id, reference: { type: "media-file", id: mediaFileId } },
		(operationId, intakeOptions) =>
			workerService.addItem(
				trickplayGenerateWorker.id,
				{ mediaFileId },
				{ ...options, ...trickplayQueueOptions(mediaFileId), operationId },
				intakeOptions,
			),
		// A dedupe hit keeps the existing job (and its operation) — drop the fresh one.
		{ isAttached: attachedToOperation },
	);

	return result;
}

function trickplayQueueOptions(mediaFileId: string) {
	return {
		dedupeKey: mediaFileId,
		reference: { type: "media-file", id: mediaFileId },
		// Enqueued inside a running cooldown: wait out what remains of it in the
		// schedule instead of starting the moment the slot frees.
		delayMs: Math.max(0, trickplayClaimPacing.pausedUntilMs - Date.now()),
	};
}

/** Serialises find-or-create per library so concurrent ingests join one operation. */
const libraryTrickplayLocks = new KeyedMutex();

/**
 * Scan/refresh-triggered generation joins ONE active operation per library:
 * the first file creates it, every later file attaches to it, and it completes
 * when the batch drains. Admin-triggered generation keeps its own operations.
 */
export async function enqueueTrickplayGenerationForLibrary(mediaFileId: string, libraryId: string): Promise<WorkerItem> {
	return await libraryTrickplayLocks.runExclusive(libraryId, async () => {
		const existing = await workerOperationRepository.findActiveByReference(trickplayGenerateWorker.id, "library", libraryId);
		// A dedupe hit returns the pre-existing job (with its own operation); the
		// helper drops a freshly created operation that ended up with zero items.
		const { result } = await enqueueWithOperation(
			{ type: trickplayGenerateWorker.id, reference: { type: "library", id: libraryId } },
			(operationId, intakeOptions) =>
				workerService.addItem(
					trickplayGenerateWorker.id,
					{ mediaFileId },
					{ ...trickplayQueueOptions(mediaFileId), operationId },
					intakeOptions,
				),
			{ operationId: existing?.id, isAttached: attachedToOperation },
		);

		return result;
	});
}

/** One shared operation for the whole catalog pass (generate-all). */
export async function enqueueTrickplayGenerationMany(
	mediaFileIds: readonly string[],
): Promise<{ operationId: string | undefined; items: WorkerItem[] }> {
	if (mediaFileIds.length === 0) return { operationId: undefined, items: [] };
	// A saturated budget cannot process this pass yet; the generator's periodic
	// warning already reports why, so skip without queueing doomed jobs.
	if (trickplayService.isStorageBudgetExhausted()) return { operationId: undefined, items: [] };

	const { operationId, result: items } = await enqueueWithOperation(
		{ type: trickplayGenerateWorker.id, reference: { type: "media-file", id: "all" } },
		(opId, intakeOptions) =>
			workerService.addItems(
				trickplayGenerateWorker.id,
				mediaFileIds.map((mediaFileId) => ({
					data: { mediaFileId },
					options: { ...trickplayQueueOptions(mediaFileId), operationId: opId },
				})),
				intakeOptions,
			),
		{ isAttached: anyAttachedToOperation },
	);

	return { operationId, items };
}
