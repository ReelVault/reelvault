import type { DiscoverMetadata, DiscoverResponse } from "@reelvault/sdk/common";
import { HOUR } from "@/config/server/server.constants";
import type { LocalMetadataCard } from "@/repositories/catalog/metadata-relations/relations.types";

/** Bumped when the on-disk layout changes; older files are treated as a miss. */
export const DISCOVER_SNAPSHOT_VERSION = 4;

/** Every snapshot file name starts with this, so pruning cannot touch other cache files. */
export const DISCOVER_SNAPSHOT_PREFIX = "discover-";

/** One snapshot must stay small enough to read from disk inside a request's budget. */
export const DISCOVER_SNAPSHOT_MAX_BYTES = 1024 * 1024;

/** A snapshot whose profile is gone from the active set retires after this long without a rebuild. */
export const DISCOVER_SNAPSHOT_INACTIVE_TTL_MS = 6 * HOUR;

/** Upper bound on in-memory entries a single prune sweep may drop. */
export const DISCOVER_SNAPSHOT_SWEEP_MAX_ENTRIES = 256;

/** A discover view as the builder stores it: every section carries the discover card (core row plus new-content call-outs), which the SDK response schema leaves untyped. */
export type DiscoverView = Omit<
	DiscoverResponse,
	"recentlyAddedMovies" | "recentlyAddedShows" | "recommendations" | "recommendedMovies" | "recommendedShows" | "trending"
> & {
	recentlyAddedMovies: DiscoverMetadata[];
	recentlyAddedShows: DiscoverMetadata[];
	recommendations: DiscoverMetadata[];
	recommendedMovies?: DiscoverMetadata[] | undefined;
	recommendedShows?: DiscoverMetadata[] | undefined;
	trending: DiscoverMetadata[];
};

/** A full max-size Discover view plus the time it was built. */
export interface DiscoverSnapshot {
	view: DiscoverView;
	generatedAt: number;
	stale: boolean;
}

/** Versioned, self-checking on-disk envelope. */
export interface DiscoverSnapshotFile {
	version: number;
	profileId: string;
	generatedAt: string;
	checksum: string;
	/** A placeholder written on a hard miss; always stale until the worker replaces it. */
	dirty: boolean;
	view: DiscoverResponse;
}

/** Global reads shared by every profile's snapshot during one refresh. */
export interface DiscoverGlobalData {
	recentlyAddedMovies: LocalMetadataCard[];
	recentlyAddedShows: LocalMetadataCard[];
	trendingActivity: Array<{ metadataId: string | null; playCount: number }>;
}
