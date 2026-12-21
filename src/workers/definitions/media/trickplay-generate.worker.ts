import { serverConfig } from "@/config/server/server.config";
import { MINUTE } from "@/config/server/server.constants";
import { trickplayService } from "@/modules/trickplay/trickplay.service";
import type { WorkerItem } from "@/repositories/workers/worker-jobs.types";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { KeyedMutex } from "@/utils/async/concurrency.utils";
import { withDomainError } from "@/utils/errors/domain.errors";
import { anyAttachedToOperation, attachedToOperation, enqueueWithOperation } from "@/workers/core/worker-operation.service";
import { workerService } from "@/workers/worker.service";
import { createWorkerDefinition, type WorkerClaimPacing, type WorkerEnqueueOptions, withClaimPacing } from "@/workers/worker.types";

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

export const trickplayGenerateWorker = withClaimPacing(
	createWorkerDefinition<{ mediaFileId: string }>(
		"trickplay-generate",
		() => serverConfig.workers.definitions.trickplayGenerate,
		({ data, logger, signal, extendTimeout }) =>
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

					// The cooldown is a claim gate, not a backlog rewrite: the next claim of
					// this worker waits until it ends, and this handler returns at once.
					const cooldownMs = serverConfig.trickplay.jobCooldownMs;
					if (cooldownMs > 0) trickplayClaimPacing.pausedUntilMs = Date.now() + cooldownMs;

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
