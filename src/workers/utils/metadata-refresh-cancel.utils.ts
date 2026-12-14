import type { WorkerItem } from "@/repositories/workers/worker-jobs.types";
import { metadataRefreshCoordinator } from "@/services/catalog/metadata/refresh/metadata-refresh.coordinator";
import { safeParseJson } from "@/utils/text/json.utils";
import { isRecord } from "@/utils/types/type.utils";

const METADATA_REFRESH_WORKER_ID = "metadata-refresh";
const METADATA_REFRESH_LANE = "refresh";

/** The title id a metadata refresh job carries: the dedupe key, reference id, or its payload. */
function metadataIdOfJob(job: Pick<WorkerItem, "dedupeKey" | "referenceId" | "data">): string | undefined {
	if (job.dedupeKey) return job.dedupeKey;
	if (job.referenceId) return job.referenceId;
	const data = safeParseJson(job.data);
	if (isRecord(data) && typeof data.metadataId === "string") return data.metadataId;

	return undefined;
}

/** Drops the metadata refresh batch primed behind a job that was just cancelled. */
export function unprimeCancelledMetadataRefresh(job: Pick<WorkerItem, "workerId" | "dedupeKey" | "referenceId" | "data">): void {
	if (job.workerId !== METADATA_REFRESH_WORKER_ID) return;
	const metadataId = metadataIdOfJob(job);
	if (metadataId !== undefined) metadataRefreshCoordinator.unprime(metadataId, METADATA_REFRESH_LANE);
}

/** Bulk form for a cascade or cancellation pass that reports every cancelled job. */
export function unprimeCancelledMetadataRefreshes(
	jobs: ReadonlyArray<Pick<WorkerItem, "workerId" | "dedupeKey" | "referenceId" | "data">>,
): void {
	for (const job of jobs) unprimeCancelledMetadataRefresh(job);
}

/** Bulk pending cancellation leaves no metadata refresh job to claim parked batches. */
export function clearPrimedForCancelledPending(workerId?: string): void {
	if (workerId === undefined || workerId === METADATA_REFRESH_WORKER_ID) metadataRefreshCoordinator.clearPrimed();
}
