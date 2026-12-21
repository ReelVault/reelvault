import type { TaskTrigger } from "@reelvault/sdk/common";

import { serverConfig } from "@/config/server/server.config";
import { MINUTE } from "@/config/server/server.constants";
import { systemResourcesService } from "@/config/system-resources.service";
import { findProfilesWithDiscoverActivity } from "@/repositories/users/discover/discover-recommendations.reader";
import { discoverRefreshMetrics } from "@/services/users/discover/discover-refresh.metrics";
import { discoverSnapshotStore } from "@/services/users/discover/discover-snapshot.store";
import type { DiscoverGlobalData } from "@/services/users/discover/discover-snapshot.types";
import { buildDiscoverFullView, loadDiscoverGlobalData } from "@/services/users/discover/discover-view.builder";
import { discoverService } from "@/services/users/discover/discover.service";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { clamp } from "@/utils/math/math.utils";
import { defineWorkerEnqueue } from "@/workers/utils/worker-enqueue.utils";
import { createWorkerDefinition } from "@/workers/worker.types";

export const DISCOVER_REFRESH_WORKER_ID = "discover-recommendations-refresh";
const DISCOVER_REFRESH_DEDUPE_KEY = "discover-recommendations-refresh";

const logger = createLogger("DiscoverRecommendationsRefresh");

export interface DiscoverRefreshResult {
	profilesRefreshed: number;
	profilesFailed: number;
	durationMs: number;
	disabled: boolean;
}

/** The scheduler reads this on every arming pass, so a settings change alters the cadence without a restart. */
export function discoverRefreshTriggers(): TaskTrigger[] {
	const hours = serverConfig.discover.recommendationRefreshHours;
	if (hours <= 0) return [];

	return [
		{ id: "discover-refresh-startup", type: "startup" },
		{ id: "discover-refresh-interval", type: "interval", intervalMinutes: Math.max(1, Math.round(hours * 60)) },
	];
}

/** Refreshes missing/stale profiles with at most two builds in flight, yielding between each. */
export async function refreshDiscoverSnapshots(signal?: AbortSignal): Promise<DiscoverRefreshResult> {
	const startedAt = performance.now();
	if (serverConfig.discover.recommendationRefreshHours <= 0) {
		return { profilesRefreshed: 0, profilesFailed: 0, durationMs: 0, disabled: true };
	}

	throwIfAborted(signal);
	const profileIds = await findProfilesWithDiscoverActivity();
	throwIfAborted(signal);

	const dueProfileIds: string[] = [];
	for (const profileId of profileIds) {
		const snapshot = await discoverSnapshotStore.get(profileId);
		if (!snapshot || snapshot.stale) dueProfileIds.push(profileId);
	}
	let globals: DiscoverGlobalData | null = null;
	if (dueProfileIds.length > 0) globals = await loadDiscoverGlobalData();
	const concurrency = clamp(systemResourcesService.getIoConcurrency(), 1, 2);
	let profilesRefreshed = 0;
	let profilesFailed = 0;

	// awaits: sequential — builds finish before orphan files are pruned
	await mapConcurrent(
		dueProfileIds,
		concurrency,
		async (profileId) => {
			try {
				throwIfAborted(signal);
				const view = await buildDiscoverFullView(profileId, globals ?? undefined, { background: true, signal });
				throwIfAborted(signal);
				await discoverSnapshotStore.put(profileId, view, false);
				// Drop the 1-minute L1 entry so the next reader sees the rebuilt view.
				discoverService.clearCache(profileId);
				profilesRefreshed++;
			} catch (error) {
				if (signal?.aborted) return;

				profilesFailed++;
				logger.warn("Discover snapshot refresh failed", { profileId, err: error });
			} finally {
				// The worker pool is in-process: hand the loop back between profiles (a profile
				// build runs for seconds, so the 1 ms timer wait that reaches poll is negligible).
				await Bun.sleep(1);
			}
		},
		signal,
	);

	const pruned = await discoverSnapshotStore.prune(profileIds);
	const durationMs = Math.round(performance.now() - startedAt);
	discoverRefreshMetrics.record(durationMs, profilesRefreshed, profilesFailed);
	logger.info("Discover snapshots refreshed", { profilesRefreshed, profilesFailed, pruned, durationMs, concurrency });

	return { profilesRefreshed, profilesFailed, durationMs, disabled: false };
}

const definition = createWorkerDefinition(
	DISCOVER_REFRESH_WORKER_ID,
	() => ({
		name: "Refresh Discover recommendations",
		description: "Precomputes per-profile Discover snapshots so requests never run the recommendation pipeline.",
		category: "application" as const,
		concurrency: clamp(systemResourcesService.getIoConcurrency(), 1, 2),
		timeoutMs: 30 * MINUTE,
		attempts: 1,
	}),
	async ({ signal }) => await refreshDiscoverSnapshots(signal),
);

// `createWorkerDefinition` takes a fixed trigger list; Discover's cadence is a live setting.
Object.defineProperty(definition, "defaultTriggers", { get: discoverRefreshTriggers, enumerable: true });

export const discoverRecommendationsRefreshWorker = definition;

const discoverRefreshEnqueue = defineWorkerEnqueue(DISCOVER_REFRESH_WORKER_ID, () => ({
	dedupeKey: DISCOVER_REFRESH_DEDUPE_KEY,
	reference: { type: "discover", id: "recommendations" },
}));

/** One coalesced job refreshes every stale profile; invalidation floods cannot grow the queue. */
export const enqueueDiscoverRefresh = (): ReturnType<typeof discoverRefreshEnqueue.enqueue> => discoverRefreshEnqueue.enqueue({});
