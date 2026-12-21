import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { FacetResults } from "@reelvault/sdk/common";

import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";

import { stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { getFacets } from "./catalog-reads.reader";
import { clearDefaultFacetCache } from "./facets.cache";

useTestDatabase();

const stubs: Array<{ restore(): void }> = [];
const result: FacetResults = { genre: { action: { value: "action", count: 2, exhaustive: true } } };

beforeEach(() => clearDefaultFacetCache());

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	clearDefaultFacetCache();
});

function countQueries(): { queries: () => number } {
	let calls = 0;
	stubs.push(
		stubMethod(metadataRepository, "findFacets", () => {
			calls++;

			return Promise.resolve(result);
		}),
	);

	return { queries: () => calls };
}

describe("getFacets", () => {
	test("answers repeat reads from one query per filter set and profile", async () => {
		const { queries } = countQueries();

		const first = await getFacets(undefined, "profile-1");
		const second = await getFacets(undefined, "profile-1");
		expect(first).toEqual(result);
		expect(second).toEqual(result);
		expect(queries()).toBe(1);

		await getFacets(undefined, "profile-2");
		expect(queries()).toBe(2);

		await getFacets({ genreIds: "g-action" }, "profile-1");
		expect(queries()).toBe(3);
	});

	test("answers repeat reads of a non-default facet selection from one query per facet set", async () => {
		const { queries } = countQueries();

		await getFacets({ facets: "resolution" }, "profile-1");
		await getFacets({ facets: "resolution" }, "profile-1");
		expect(queries()).toBe(1);

		await getFacets({ facets: "genre" }, "profile-1");
		expect(queries()).toBe(2);

		await getFacets({ facets: "genre" }, "profile-1");
		expect(queries()).toBe(2);
	});
});
