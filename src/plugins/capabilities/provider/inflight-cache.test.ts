import { describe, expect, test } from "bun:test";

import { SystemResourcesService } from "@/config/system-resources.service";
import { MIB } from "@/utils/bytes/bytes.utils";

import { providerCacheByteBudget, providerCaches, ProviderResultCaches, resetProviderCaches } from "./inflight.cache";

describe("ProviderResultCaches", () => {
	test("keeps each provider-scoped cache independent of the others", () => {
		const caches = new ProviderResultCaches();

		caches.details.set("a", []);
		caches.genres.set("g", []);
		expect(caches.details.get("a")).toEqual([]);
		expect(caches.genres.get("g")).toEqual([]);
		expect(caches.season.get("a")).toBeNull();
		expect(caches.aggregatedDetails.get("a")).toBeNull();
		expect(caches.episode.get("a")).toBeNull();
		expect(caches.person.get("a")).toBeNull();
		expect(caches.discovery.get("a")).toBeNull();
	});

	test("scales the per-cache byte budget with installed memory", () => {
		const at1GiB = new SystemResourcesService({ totalMemoryKiB: () => 1 * 1_024 * 1_024 });
		const at2GiB = new SystemResourcesService({ totalMemoryKiB: () => 2 * 1_024 * 1_024 });
		const at8GiB = new SystemResourcesService({ totalMemoryKiB: () => 8 * 1_024 * 1_024 });

		// At 1 GiB the scaled value (1 MiB per GiB) already sits at the halved floor's level, so it stands.
		expect(providerCacheByteBudget(at1GiB)).toBe(MIB);
		expect(providerCacheByteBudget(at2GiB)).toBe(2 * MIB);
		expect(providerCacheByteBudget(at8GiB)).toBe(8 * MIB);
	});

	test("evicts an older provider result once the byte budget is spent", () => {
		const caches = new ProviderResultCaches({ getRamScaled: () => 200 });
		const details = (title: string) => [{ provider: "test", metadata: { externalId: "e", title, releaseDate: "" } }];

		caches.details.set("first", details("x"));
		caches.details.set("second", details("y"));

		expect(caches.details.get("first")).toBeNull();
		expect(caches.details.get("second")).toEqual(details("y"));
	});

	test("holds more than one result in a provider cache", () => {
		resetProviderCaches();
		const caches = providerCaches();

		caches.details.set("first", []);
		caches.details.set("second", []);

		expect(caches.details.get("first")).toEqual([]);
		expect(caches.details.get("second")).toEqual([]);
	});
});
