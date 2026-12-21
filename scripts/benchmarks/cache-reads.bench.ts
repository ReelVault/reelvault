/**
 * Warm cache-hit timings for the three polling/browse hotspots from the 1.4.0
 * audit: admin stats, the default six facets and a repeated media-files list.
 * The suites that own the cold SQL live in `repositories.bench.ts` and `query-plan.bench.ts`.
 */
import { bench, suiteArgs } from "benchkit";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { adminService } from "@/services/admin/admin.service";
import { getFacets } from "@/services/catalog/metadata/records/catalog-reads.reader";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { getCachedResponseBody, responseCacheKey, setCachedResponseBody } from "@/utils/cache/response-body.cache";

import { seedCatalog } from "./lib/seed.utils";

export const meta = { description: "Warm cache-hit timings: admin stats, default facets, repeated media-files list body" };

const PROFILE_ID = "profile-bench";
const args = suiteArgs();

console.log("[cache-reads] migrating isolated benchmark database...");
databaseFactory.migrate();
console.log(`[cache-reads] seeding ${args.rows} catalog rows...`);
seedCatalog(databaseFactory.sqlite, {
	rows: args.rows,
	repositoryExtras: true,
	profile: { id: PROFILE_ID },
	analyze: true,
});

// Prime each cache so every sample below measures the warm path a poll/browser repeat sees.
await adminService.stats();
await getFacets(undefined, PROFILE_ID);
const listKey = responseCacheKey({
	pathWithQuery: "/v1/media-files?limit=24",
	cookie: "bench-session",
	profileId: PROFILE_ID,
	auth: "Bearer bench",
	apiKey: "",
});
setCachedResponseBody(listKey, {
	etag: '"bench"',
	body: new TextEncoder().encode("{}"),
	bodyByteLength: 2,
	expiresAt: Number.POSITIVE_INFINITY,
	encoded: new Map(),
});

// Direct warm-hit reads on the real MemoryCache class: 10,000 entries with
// rotating keys, so no single-key call site can const-fold the lookup. The
// loop count is in the bench name; each sample is 1,000 gets.
const LOOKUP_GET_KEYS = Array.from({ length: 10_000 }, (_, index) => `bench-lookup-${index}`);
const lookupCache = new MemoryCache<number>({ maxSize: LOOKUP_GET_KEYS.length });
for (let index = 0; index < LOOKUP_GET_KEYS.length; index++) lookupCache.set(LOOKUP_GET_KEYS[index] ?? "", index);
let lookupCursor = 0;

bench(
	"MemoryCache.get warm hit (10k entries, 1000 rotating keys)",
	() => {
		let sink = 0;
		for (let count = 0; count < 1000; count++) {
			sink += lookupCache.get(LOOKUP_GET_KEYS[lookupCursor] ?? "") ?? 0;
			lookupCursor = lookupCursor + 1 === LOOKUP_GET_KEYS.length ? 0 : lookupCursor + 1;
		}

		return sink;
	},
	{ warmup: 5, iterations: args.iterations },
);

bench("admin stats (warm cache)", async () => await adminService.stats(), { warmup: 5, iterations: args.iterations });
bench("default facets (warm cache)", async () => await getFacets(undefined, PROFILE_ID), { warmup: 5, iterations: args.iterations });
bench("media-files list (warm response body)", () => getCachedResponseBody(listKey), {
	warmup: 5,
	iterations: args.iterations,
});
