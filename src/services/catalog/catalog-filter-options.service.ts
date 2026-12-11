import type { CatalogFilterOptions } from "@reelvault/sdk/common";
import { readCatalogFilterValues } from "@/repositories/catalog/catalog-filter-options.reader";

/** Server-driven filter values for the catalog, with the time they were computed. */
export async function getCatalogFilterOptions(): Promise<CatalogFilterOptions> {
	const values = await readCatalogFilterValues();

	return { ...values, updatedAt: new Date().toISOString() };
}
