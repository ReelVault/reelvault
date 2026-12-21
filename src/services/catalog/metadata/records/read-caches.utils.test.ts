import { expect, test } from "bun:test";

import { registerCatalogWriteInvalidation } from "@/system/extensions/catalog-write.events";

import { invalidateReadCaches } from "./read-caches.utils";

test("a catalog write drops every registered admin cache snapshot", () => {
	let invalidations = 0;
	const unsubscribe = registerCatalogWriteInvalidation(() => {
		invalidations++;
	});

	try {
		invalidateReadCaches();

		expect(invalidations).toBe(1);
	} finally {
		unsubscribe();
	}

	invalidateReadCaches();
	expect(invalidations).toBe(1);
});
