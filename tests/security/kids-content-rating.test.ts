// awaits: sequential-file — every request runs after its rows are seeded and the session stub is installed
import { afterEach, beforeEach, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { apiRouter } from "@/api/routes/api.routes";
import { invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";
import { schema } from "@/integrations/drizzle-orm/database.schema";

import { stubSignedInSession } from "../helpers/better-auth-session.helper";
import { clearPolicyState, insertPolicyProfiles } from "../helpers/kids-policy.fixture";
import { insertMovieMediaFile } from "../helpers/media.fixture";
import type { MethodStub } from "../helpers/method-stub.helper";
import { insertGenres } from "../helpers/rows.fixture";
import { useTestDatabase } from "../helpers/test-database.helper";
import { listApiRoutes, type RouteEntry } from "./security.helper";

/**
 * Content-rating policy over the whole route table: a Kids profile must never read a
 * title above its ceiling, whether the title is addressed directly (its metadata or
 * media-file id in the path) or listed (catalog, search, facets, per-profile shelves).
 * The route table comes from the router itself, so a new catalog read is covered
 * without editing this file.
 */

const db = useTestDatabase();
const stubs: MethodStub[] = [];

const KIDS_PROFILE = "profile-kids";
const ALLOWED_ID = "sweep-allowed-movie";
const FORBIDDEN_ID = "sweep-forbidden-movie";
const UNRATED_ID = "sweep-unrated-movie";
const ALLOWED_TITLE = "Sweep Allowed G";
const FORBIDDEN_TITLE = "Sweep Forbidden R";
const UNRATED_TITLE = "Sweep Unrated";
const FORBIDDEN_GENRE_ID = "sweep-forbidden-genre";
const ALLOWED_GENRE_ID = "sweep-allowed-genre";

let forbiddenFileId = "";

/** Long-lived responses (event streams, segment downloads) can legitimately outlast a probe. */
const STREAMING_PATH = /\/(events|stream|segments?|hls)(\/|$)/;
const REPLACED_PARAM = /:[A-Za-z_]+/g;

/** Every string a leak of a hidden title could carry: its title, id and file name. */
const FORBIDDEN_SENTINELS = [FORBIDDEN_TITLE, FORBIDDEN_ID, "sweep-forbidden.mkv", UNRATED_TITLE, UNRATED_ID, "sweep-unrated.mkv"];

function eqId(id: string) {
	return eq(schema.metadata.id, id);
}

async function seedCatalog(): Promise<void> {
	const client = db.client();
	await insertPolicyProfiles(client);
	forbiddenFileId = await insertMovieMediaFile(client, "/movies/sweep-forbidden.mkv", FORBIDDEN_ID);
	await insertMovieMediaFile(client, "/movies/sweep-allowed.mkv", ALLOWED_ID);
	await insertMovieMediaFile(client, "/movies/sweep-unrated.mkv", UNRATED_ID);
	await client.update(schema.metadata).set({ contentRating: "R", title: FORBIDDEN_TITLE }).where(eqId(FORBIDDEN_ID));
	await client.update(schema.metadata).set({ contentRating: "G", title: ALLOWED_TITLE }).where(eqId(ALLOWED_ID));
	await client.update(schema.metadata).set({ contentRating: null, title: UNRATED_TITLE }).where(eqId(UNRATED_ID));
	await insertGenres(client, [
		{ id: FORBIDDEN_GENRE_ID, stableKey: FORBIDDEN_GENRE_ID, name: "Sweep Forbidden Genre" },
		{ id: ALLOWED_GENRE_ID, stableKey: ALLOWED_GENRE_ID, name: "Sweep Allowed Genre" },
	]);
	await client.insert(schema.metadataGenres).values([
		{ metadataId: FORBIDDEN_ID, genreId: FORBIDDEN_GENRE_ID },
		{ metadataId: ALLOWED_ID, genreId: ALLOWED_GENRE_ID },
	]);
}

/** The route template with the hidden title's ids in every id slot, so a read of it is addressed directly. */
function sweepPath(route: RouteEntry): string {
	return route.template
		.replaceAll(REPLACED_PARAM, (param) => {
			if (param === ":metadataId") return FORBIDDEN_ID;
			if (param === ":mediaFileId") return forbiddenFileId;

			return "00000000-0000-4000-8000-000000000000";
		})
		.replaceAll("*", "probe");
}

async function get(path: string): Promise<Response> {
	return await apiRouter.handle(
		new Request(`http://localhost${path}`, { headers: { authorization: "Bearer test", "x-profile-id": KIDS_PROFILE } }),
	);
}

beforeEach(async () => {
	clearRateLimitBuckets();
	invalidateSessionCache();
	await seedCatalog();
	stubs.push(stubSignedInSession("user-1"));
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	clearPolicyState();
	clearRateLimitBuckets();
});

test("no signed-in read route returns a title above the Kids profile's ceiling", async () => {
	const findings: string[] = [];

	for (const route of listApiRoutes()) {
		if (route.method !== "GET" || route.template.startsWith("/v1/admin/") || STREAMING_PATH.test(sweepPath(route))) continue;
		const response = await get(sweepPath(route));
		if (response.status !== 200) continue;
		const body = await response.text();
		for (const sentinel of FORBIDDEN_SENTINELS) {
			if (body.includes(sentinel)) findings.push(`GET ${route.template} leaked ${sentinel}`);
		}
	}

	expect(findings).toEqual([]);
});

test("the catalog list counts only the titles below the Kids ceiling", async () => {
	const response = await get("/v1/metadata/");
	const body = (await response.json()) as { data: Array<{ id: string }>; total: number };

	expect(response.status).toBe(200);
	expect(body.data.map((title) => title.id)).toEqual([ALLOWED_ID]);
	expect(body.total).toBe(1);
});

test("the search page lists only the titles below the Kids ceiling", async () => {
	const response = await get("/v1/search/?q=Sweep");
	const body = (await response.json()) as { data: Array<{ type: string; id: string }> };

	expect(response.status).toBe(200);
	expect(
		body.data
			.filter((result) => result.type === "movie")
			.map((result) => result.id)
			.toSorted(),
	).toEqual([ALLOWED_ID]);
});

test("the facet counters leave out a genre carried only by a title above the Kids ceiling", async () => {
	const response = await get("/v1/metadata/facets");
	const body = (await response.json()) as { genre: Record<string, { count: number }> };

	expect(response.status).toBe(200);
	expect(body.genre[ALLOWED_GENRE_ID]?.count).toBe(1);
	expect(body.genre[FORBIDDEN_GENRE_ID]).toBeUndefined();
});
