import { serverConfig } from "@/config/server/server.config";
import { metadataRefreshService } from "@/services/catalog/metadata/refresh/metadata-refresh.runtime";
import { withDomainError } from "@/utils/domain.errors";
import { CATALOG_LIST_PATH_PREFIXES, invalidateResponseBodiesForPathPrefixes } from "@/utils/response-body.cache";
import type { ApplicationContext } from "@/utils/task-context.types";
import { toApplicationContext } from "@/workers/utils/task-context.mapper";
import { defineWorkerEnqueue } from "@/workers/utils/worker-enqueue.utils";
import { createWorkerDefinition } from "@/workers/worker.types";

export type MetadataRefreshTrigger = "explicit" | "scan" | "scheduled" | "bulk";

export interface MetadataRefreshData {
	metadataId: string;
	trigger?: MetadataRefreshTrigger | undefined;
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

			const result = await metadataRefreshService.refresh(data.metadataId, {
				trigger: data.trigger,
				correlationId: context.correlationId,
				operationId: context.operationId,
				signal: context.signal,
			});
			// A refresh rewrites titles, credits and artwork the cached list responses embed.
			invalidateResponseBodiesForPathPrefixes(CATALOG_LIST_PATH_PREFIXES);

			return result;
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
