import type { DiscoverResponse } from "@reelvault/sdk/common";
import { serverConfig } from "@/config/server/server.config";
import { DAY, MINUTE } from "@/config/server/server.constants";
import { systemResourcesService } from "@/config/system-resources.service";
import { assertProfileId } from "@/utils/domain.errors";
import { createLogger } from "@/utils/logger.utils";
import { clamp } from "@/utils/math.utils";
import { MemoryCache } from "@/utils/memory.cache";
import { detachCatching } from "@/utils/promise.utils";
import { discoverSnapshotStore } from "./discover-snapshot.store";
import { buildDiscoverFallback, loadDiscoverGlobalData } from "./discover-view.builder";

/** Beyond this age a snapshot is too untrustworthy to serve whole rows from. */
const MAX_SNAPSHOT_AGE_MS = DAY;

/** One burst of writes enqueues one refresh, not one per invalidated profile. */
const REFRESH_ENQUEUE_COOLDOWN_MS = 10_000;

export interface DiscoverViewResult {
	view: DiscoverResponse;
	stale: boolean;
}

class DiscoverService {
	readonly serviceName = "DiscoverService";
	readonly logger = createLogger("DiscoverService");

	/** L1 hot requests skip the snapshot lookup entirely; correctness does not depend on it. */
	private readonly cache = new MemoryCache<DiscoverResponse>({
		ttlMs: MINUTE,
		maxSize: systemResourcesService.getRamScaled(12, 25, 100),
		name: "discover",
	});
	private refreshInFlight: Promise<void> | null = null;
	private lastEnqueueAt = 0;
	private enqueuerOverride: (() => Promise<void>) | undefined;

	async getDiscoverView(query: { limit?: number }, profileId?: string): Promise<DiscoverResponse> {
		return (await this.getDiscoverViewWithMeta(query, profileId)).view;
	}

	/** Same view plus a staleness bit the route exposes as `X-Discover-Stale: 1`. */
	async getDiscoverViewWithMeta(query: { limit?: number }, profileId?: string): Promise<DiscoverViewResult> {
		assertProfileId(profileId);
		const limit = clamp(query.limit ?? 10, 1, 50);
		const { full, stale } = await this.loadFullView(profileId);

		const recommendations = full.recommendations.slice(0, limit);
		const recommendedMovies = (full.recommendedMovies ?? []).slice(0, limit);
		const recommendedShows = (full.recommendedShows ?? []).slice(0, limit);
		// The three lists are sliced separately, so keep the reason of every title any of them still serves.
		const servedIds = new Set([...recommendations, ...recommendedMovies, ...recommendedShows].map((metadata) => metadata.id));

		return {
			stale,
			view: {
				recentlyAddedMovies: full.recentlyAddedMovies.slice(0, limit),
				recentlyAddedShows: full.recentlyAddedShows.slice(0, limit),
				recommendations,
				recommendedMovies,
				recommendedShows,
				recommendationReasons: (full.recommendationReasons ?? []).filter((reason) => servedIds.has(reason.metadataId)),
				trending: full.trending.slice(0, limit),
			},
		};
	}

	/** L1 → snapshot → cheap placeholder. Full builds never run on a request path. */
	private async loadFullView(profileId: string): Promise<{ full: DiscoverResponse; stale: boolean }> {
		const hot = this.cache.get(profileId);
		if (hot) return { full: hot, stale: false };

		const snapshot = await discoverSnapshotStore.get(profileId);
		if (snapshot) {
			if (Date.now() - snapshot.generatedAt > MAX_SNAPSHOT_AGE_MS) {
				this.logger.warn("Discover snapshot is beyond the maximum age — serving the cheap fallback", { profileId });
				const fallback = this.fallbackFromView(snapshot.view);
				this.cache.set(profileId, fallback);
				this.enqueueRefresh();

				return { full: fallback, stale: true };
			}

			this.cache.set(profileId, snapshot.view);
			if (snapshot.stale) this.enqueueRefresh();

			return { full: snapshot.view, stale: snapshot.stale };
		}

		// Hard miss: a dirty placeholder plus a background build. The old 4–5 s
		// synchronous pipeline is never allowed to hold the HTTP response.
		const globals = await loadDiscoverGlobalData();
		const fallback = await buildDiscoverFallback(profileId, globals);
		await discoverSnapshotStore.put(profileId, fallback, true);
		this.cache.set(profileId, fallback);
		this.enqueueRefresh();

		return { full: fallback, stale: true };
	}

	/** Zero-cost fallback from a snapshot already in memory: keep global rows, drop recommendations. */
	private fallbackFromView(view: DiscoverResponse): DiscoverResponse {
		return {
			...view,
			recommendations: [],
			recommendedMovies: [],
			recommendedShows: [],
			recommendationReasons: [],
		};
	}

	/** A profile write makes its cached view stale without deleting the snapshot a concurrent reader may need. */
	markStale(profileId: string): void {
		discoverSnapshotStore.markStale(profileId);
		this.cache.delete(profileId);
		this.enqueueRefresh();
	}

	/** A catalog/library write marks every profile's snapshot dirty. */
	markAllStale(): void {
		this.cache.clear();
		discoverSnapshotStore.clearMemory();
		discoverSnapshotStore.markAllStale();
		this.enqueueRefresh();
	}

	clearCache(profileId?: string): void {
		if (profileId) {
			// Cache keys are the profileId itself (not a `profileId:...` prefix).
			this.cache.delete(profileId);
			discoverSnapshotStore.clearMemory(profileId);

			return;
		}

		this.cache.clear();
		discoverSnapshotStore.clearMemory();
		this.lastEnqueueAt = 0;
	}

	/** Test seam for the background enqueue; `undefined` restores the real worker enqueue. */
	setRefreshEnqueuer(enqueuer?: () => Promise<void>): void {
		this.enqueuerOverride = enqueuer;
	}

	/** Coalesced fire-and-forget enqueue: a stale response never waits for the queue. */
	private enqueueRefresh(): void {
		const now = Date.now();
		if (
			serverConfig.discover.recommendationRefreshHours <= 0 ||
			this.refreshInFlight ||
			now - this.lastEnqueueAt < REFRESH_ENQUEUE_COOLDOWN_MS
		)
			return;
		this.lastEnqueueAt = now;

		const enqueue = async (): Promise<void> => {
			try {
				if (this.enqueuerOverride) {
					await this.enqueuerOverride();

					return;
				}

				const { enqueueDiscoverRefresh } = await import("@/workers/definitions/users/discover-recommendations-refresh.worker");
				await enqueueDiscoverRefresh();
			} finally {
				this.refreshInFlight = null;
			}
		};
		this.refreshInFlight = enqueue();
		detachCatching(this.refreshInFlight, (error: unknown) =>
			this.logger.warn("Could not enqueue background Discover refresh", { err: error }),
		);
	}
}

export const discoverService = new DiscoverService();
