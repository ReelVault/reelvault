import { describe, expect, test } from "bun:test";
import { SystemResourcesService } from "@/config/system-resources.service";
import { MIB } from "@/utils/bytes.utils";
import { auditResultCacheBudget, createAuditResultCache } from "./audit.service";

const report = { totalFilesChecked: 1, suspectCount: 0, suspects: [] };

describe("media audit result cache", () => {
	test("scales the byte budget with installed memory", () => {
		const at2GiB = new SystemResourcesService({ totalMemoryKiB: () => 2 * 1_024 * 1_024 });
		const at8GiB = new SystemResourcesService({ totalMemoryKiB: () => 8 * 1_024 * 1_024 });

		expect(auditResultCacheBudget(at2GiB)).toBe(4 * MIB);
		expect(auditResultCacheBudget(at8GiB)).toBe(16 * MIB);
	});

	test("evicts an older completed report once the byte budget is spent", () => {
		const cache = createAuditResultCache({ maxWeight: 120 });

		cache.set("first", report);
		cache.set("second", report);

		expect(cache.get("first")).toBeNull();
		expect(cache.get("second")).toEqual(report);
	});
});
