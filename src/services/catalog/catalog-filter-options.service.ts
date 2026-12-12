import type { CatalogFilterOptions } from "@reelvault/sdk/common";
import { readCatalogFilterValues } from "@/repositories/catalog/catalog-filter-options.reader";
import { catalogFilterOptionsCache } from "./catalog-filter-options.cache";

/** Server-driven filter values for the catalog, served from the global cache with the time they were computed. */
export async function getCatalogFilterOptions(): Promise<CatalogFilterOptions> {
	return await catalogFilterOptionsCache.getCatalogFilterOptions(readCatalogFilterValues);
}
