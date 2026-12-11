/**
 * Warm cache-hit timings for the three polling/browse hotspots from the 1.4.0
 * audit: admin stats, the default six facets and a repeated media-files list.
 * The suites that own the cold SQL live in `repositories.bench.ts` and `query-plan.bench.ts`.
 */
import { bench, suiteArgs } from "benchkit";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { adminService } from "@/services/admin/admin.service";
import { getFacets } from "@/services/catalog/metadata/records/catalog-reads.reader";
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
setCachedResponseBody(listKey, { etag: '"bench"', body: "{}", expiresAt: Number.POSITIVE_INFINITY, encoded: new Map() });

bench("admin stats (warm cache)", async () => await adminService.stats(), { warmup: 5, iterations: args.iterations });
bench("default facets (warm cache)", async () => await getFacets(undefined, PROFILE_ID), { warmup: 5, iterations: args.iterations });
bench("media-files list (warm response body)", () => getCachedResponseBody(listKey), {
	warmup: 5,
	iterations: args.iterations,
});
