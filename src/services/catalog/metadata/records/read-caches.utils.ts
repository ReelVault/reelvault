import { clearSimilarIdsCache } from "@/repositories/catalog/metadata/metadata-recommendations.reader";
import { clearUniversalSearchNamedCache } from "@/repositories/catalog/universal-search.reader";
import { markRecommendationFeatureCensusDirty } from "@/repositories/users/discover/recommendation-census.reader";
import { markCatalogFilterValuesStale } from "@/services/catalog/catalog-filter-options.cache";
import { discoverService } from "@/services/users/discover/discover.service";
import { notifyCatalogWrite } from "@/system/extensions/catalog-write.events";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";

import { clearDefaultFacetCache } from "./facets.cache";

/** Clears every read cache whose content depends on metadata/relations, marking the census stale for a background refresh. */
export function invalidateReadCaches(): void {
	invalidateResponseBodies();
	clearSimilarIdsCache();
	clearUniversalSearchNamedCache();
	clearDefaultFacetCache();
	markCatalogFilterValuesStale();
	markRecommendationFeatureCensusDirty();
	discoverService.markAllStale();
	// Admin stats are computed from catalog tables; the composition root wires
	// their invalidation here so the catalog layer never imports the admin layer.
	notifyCatalogWrite();
}

/** For writes that cannot change recommendation traits: artwork still needs to refresh on the page. */
export function invalidateResponseCaches(): void {
	invalidateResponseBodies();
	clearDefaultFacetCache();
}
