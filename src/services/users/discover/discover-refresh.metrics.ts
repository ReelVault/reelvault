/** Last completed refresh of the background Discover snapshot worker. */
export interface DiscoverRefreshMetrics {
	lastDurationMs: number | null;
	lastRefreshed: number;
	lastFailed: number;
	totalRefreshes: number;
}

class DiscoverRefreshMetricsRegistry {
	private current: DiscoverRefreshMetrics = {
		lastDurationMs: null,
		lastRefreshed: 0,
		lastFailed: 0,
		totalRefreshes: 0,
	};

	record(durationMs: number, refreshed: number, failed: number): void {
		this.current = {
			lastDurationMs: durationMs,
			lastRefreshed: refreshed,
			lastFailed: failed,
			totalRefreshes: this.current.totalRefreshes + 1,
		};
	}

	snapshot(): DiscoverRefreshMetrics {
		return { ...this.current };
	}

	reset(): void {
		this.current = {
			lastDurationMs: null,
			lastRefreshed: 0,
			lastFailed: 0,
			totalRefreshes: 0,
		};
	}
}

export const discoverRefreshMetrics = new DiscoverRefreshMetricsRegistry();
