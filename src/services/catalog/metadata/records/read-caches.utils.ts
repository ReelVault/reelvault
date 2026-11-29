import { markRecommendationFeatureCensusDirty } from "@/repositories/discover-recommendations.reader";
import { clearSimilarIdsCache } from "@/repositories/metadata-recommendations.reader";
import { discoverService } from "@/services/users/discover.service";
import { invalidateResponseBodies } from "@/utils/response-body.cache";
import { clearDefaultFacetCache } from "./facets.cache";

/** Clears every read cache whose content depends on metadata/relations, marking the census stale for a background refresh. */
export function invalidateReadCaches(): void {
	invalidateResponseBodies();
	clearSimilarIdsCache();
	clearDefaultFacetCache();
	markRecommendationFeatureCensusDirty();
	discoverService.markAllStale();
}

/** For writes that cannot change recommendation traits: artwork still needs to refresh on the page. */
export function invalidateResponseCaches(): void {
	invalidateResponseBodies();
	clearDefaultFacetCache();
}
