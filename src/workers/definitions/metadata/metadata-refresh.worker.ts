import { serverConfig } from "@/config/server/server.config";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { metadataService } from "@/services/catalog/metadata/metadata.service";
import { metadataRefreshCoordinator } from "@/services/catalog/metadata/refresh/metadata-refresh.coordinator";
import { metadataRefreshService } from "@/services/catalog/metadata/refresh/metadata-refresh.runtime";
import { invalidateCatalogListsInBackground } from "@/utils/cache/response-body.cache";
import { withDomainError } from "@/utils/errors/domain.errors";
import type { ApplicationContext } from "@/utils/safe-execute/task-context.types";
import { toApplicationContext } from "@/workers/utils/task-context.mapper";
import { defineWorkerEnqueue } from "@/workers/utils/worker-enqueue.utils";
import { createWorkerDefinition } from "@/workers/worker.types";

export type MetadataRefreshTrigger = "explicit" | "scan" | "scheduled" | "bulk";

export interface MetadataRefreshData {
	metadataId: string;
	trigger?: MetadataRefreshTrigger | undefined;
	/** `images` refreshes only the artwork; absent or `all` is the full title refresh. */
	scope?: "all" | "images" | undefined;
}

export interface MetadataRefreshResult {
	metadataId: string;
	providerId: string;
}

// ─── Worker Definition ────────────────────────────────────────────────────────

export const metadataRefreshWorker = createWorkerDefinition<MetadataRefreshData>(
	"metadata-refresh",
	() => serverConfig.workers.definitions.metadataRefresh,
	async (context) => await refreshMetadataTask(context.data, toApplicationContext(context)),
);

// ─── Task Function ────────────────────────────────────────────────────────────

export async function refreshMetadataTask(data: MetadataRefreshData, context: ApplicationContext = {}): Promise<MetadataRefreshResult> {
	return await withDomainError(
		`Metadata refresh failed: ${data.metadataId}`,
		async () => {
			context.signal?.throwIfAborted();

			// The coordinator owns the per-title lease: a wider scope requested
			// while this run executes trails behind it instead of being dropped
			// by the worker dedupe key, and no two runs for a title interleave.
			return await metadataRefreshCoordinator.request(
				data.metadataId,
				data.scope ?? "all",
				async (scope) => {
					if (scope === "images") {
						await metadataService.refreshImages(data.metadataId, { force: true }, context.signal);
						invalidateCatalogListsInBackground();
						const title = await metadataRepository.findProviderDetails(data.metadataId);

						return { metadataId: data.metadataId, providerId: title?.primaryProviderId ?? title?.providers[0]?.name ?? "" };
					}

					const result = await metadataRefreshService.refresh(data.metadataId, {
						trigger: data.trigger,
						correlationId: context.correlationId,
						operationId: context.operationId,
						signal: context.signal,
					});
					// A refresh rewrites titles, credits and artwork the cached list responses embed.
					invalidateCatalogListsInBackground();

					return result;
				},
				"refresh",
			);
		},
		"metadata.refresh_failed",
	);
}

// ─── Enqueue Function ─────────────────────────────────────────────────────────

const metadataRefreshEnqueue = defineWorkerEnqueue<MetadataRefreshData>(metadataRefreshWorker.id, (data) => ({
	dedupeKey: data.metadataId,
	reference: { type: "metadata", id: data.metadataId },
}));

export const enqueueMetadataRefresh = metadataRefreshEnqueue.enqueue;

export const enqueueManyMetadataRefresh = metadataRefreshEnqueue.enqueueMany;
