import { SystemResourcesService } from "@/config/system-resources.service";
import { MIB } from "@/utils/bytes/bytes.utils";

/**
 * Applies a cache budget function to each installed-RAM value. The owner test
 * pins the resulting budgets to literals; only the host-resource wiring is
 * shared here.
 */
export function budgetsFromMemory<T>(budgets: (resources: SystemResourcesService) => T, gibValues: readonly number[]): T[] {
	return gibValues.map((gib) => budgets(new SystemResourcesService({ totalMemoryKiB: () => gib * MIB })));
}
