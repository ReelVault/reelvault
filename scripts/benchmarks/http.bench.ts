import {
	type BenchmarkArgs,
	httpScenarioMetrics,
	type HttpScenarioResult,
	identityIndexFor,
	printHttpResults,
	printTable,
	runScenarioMatrix,
	subnetIp,
	suiteArgs,
	task,
	toScenarioEntries,
	weightedMix,
} from "benchkit";
import { spawnSync } from "bun";

import { assertColdCacheStats, fetchCacheStats } from "./lib/cache-integrity.utils";
import { deepestAcceptedOffset, deepestAcceptedPage, maxAcceptedOffset } from "./lib/pagination.fixture";
import { suiteServerFixture } from "./lib/server.fixture";
import { type ManagedServer, repoRoot } from "./lib/server.launcher";

interface ScenarioContext {
	baseUrl: string;
	cookies: readonly string[];
	/** Admin session cookie — admin-only endpoints reject the worker identities. */
	adminCookie: string;
	/** Actual profile owned by the admin user (not a worker profile — those are a different user). */
	adminProfileId: string;
	profileIdFor: (workerIndex: number) => string;
	imageId: string;
	movieDetailId: string;
	tvDetailId: string;
	mediaFileId: string;
	libraryId: string;
	seasonId: string;
	episodeId: string;
	genreId: string;
	personId: string;
	/** Seeded catalog rows — scenarios scale off it (e.g. deep pagination pages). */
	seededRows: number;
	/** When true, requests send `Cache-Control: no-cache` to bypass the server-side body cache. */
	noCache: boolean;
	/** nextCursor from the watched-history first page (empty before cursor support exists). */
	watchedHistoryCursor: string;
	/** Card-grid metadata ids for the batch playback-suggestions endpoint. */
	batchSuggestionIds: string;
}

type RequestBuilder = (context: ScenarioContext, workerIndex: number, requestIndex: number) => Request;

/** Fallback identity scheme used before a managed server provides real profiles. */
const defaultProfileIdFor = (index: number): string => `profile-bench-${index}`;

/** Simulated client identities; each gets its own signed session and profile. */
const WORKER_IDENTITIES = 10;

/** Commit of the server code this run actually exercises (recorded in the JSON result). */
function currentCommit(): string {
	const result = spawnSync({ cmd: ["git", "rev-parse", "--short", "HEAD"], cwd: repoRoot, stdout: "pipe", stderr: "pipe" });

	return result.exitCode === 0 ? result.stdout.toString().trim() : "unknown";
}

function authHeaders(context: ScenarioContext, workerIndex: number, requestIndex: number, withProfile = false): RequestInit {
	const identityIndex = identityIndexFor(workerIndex, requestIndex, context.cookies.length);
	const cookie = context.cookies[identityIndex];
	const ip = subnetIp(77, identityIndex);
	const headers: Record<string, string> = {
		...(cookie ? { cookie } : {}),
		"x-forwarded-for": ip,
	};
	if (withProfile) {
		headers["x-profile-id"] = context.profileIdFor(identityIndex);
	}

	if (context.noCache) headers["cache-control"] = "no-cache";

	return { headers };
}

// The full /v1/health probe returns 503 whenever any subsystem is degraded
// (e.g. low disk on a shared runner), which would report 0 req/s here. /ready
// is the public dependency-light probe the load harness needs.
const health: RequestBuilder = (context) => new Request(`${context.baseUrl}/v1/health/ready`);

const metadataList: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/metadata?limit=24&page=${(requestIndex % 20) + 1}`, authHeaders(context, workerIndex, requestIndex));

const globalSearch: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(
		`${context.baseUrl}/v1/search?q=${encodeURIComponent(requestIndex % 2 === 0 ? "star" : "benchmark")}&limit=10`,
		authHeaders(context, workerIndex, requestIndex),
	);

// A non-prefix (typo) query: FTS prefix matches nothing, so the handler falls
// back to leading-wildcard LIKE + per-candidate fuzzy scoring — a distinct,
// much heavier code path than the prefix search above.
const typoSearch: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/search?q=statr&limit=10`, authHeaders(context, workerIndex, requestIndex));

// Same fallback with a substring no title contains: the trigram probe skips
// the full-catalog LIKE scan that this case used to pay for.
const typoSearchNoMatch: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/search?q=zzzq&limit=10`, authHeaders(context, workerIndex, requestIndex));

const imageServing: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/images/${context.imageId}?w=342`, authHeaders(context, workerIndex, requestIndex));

const discoverFeed: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/discover?limit=10`, authHeaders(context, workerIndex, requestIndex, true));

// ─── Composite detail / per-profile scenarios ────────────────────────────────

const movieDetail: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/metadata/${context.movieDetailId}`, authHeaders(context, workerIndex, requestIndex));

const tvDetail: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/metadata/${context.tvDetailId}`, authHeaders(context, workerIndex, requestIndex));

const similarTitles: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/metadata/${context.movieDetailId}/similar?limit=12`, authHeaders(context, workerIndex, requestIndex));

const continueWatching: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/me/continue-watching?limit=12`, authHeaders(context, workerIndex, requestIndex, true));

const playbackView: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/playback-sessions/view/${context.mediaFileId}`, authHeaders(context, workerIndex, requestIndex, true));

// Card-grid batch endpoint: 12 ids exercises the per-id fan-out the batch path
// must collapse (previously ~3-5 statements per id).
const batchSuggestions: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(
		`${context.baseUrl}/v1/me/playback-suggestions?metadataIds=${context.batchSuggestionIds}`,
		authHeaders(context, workerIndex, requestIndex, true),
	);

// Episode playback view: exercises the next-episode resolution, which scanned
// one paginated season query per later season before the single-query rewrite.
const playbackViewEpisode: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/playback-sessions/view/mf-ep-0-0-0`, authHeaders(context, workerIndex, requestIndex, true));

const watchedHistory: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/me/watched-history?limit=50`, authHeaders(context, workerIndex, requestIndex, true));

const watchedHistoryDeepPage: RequestBuilder = (context, workerIndex, requestIndex) => {
	// History seeds 300 rows per profile; at limit 50 page 4 has OFFSET 150, so
	// the joined query scans past 150 rows before returning — the offset cost
	// this should later be compared against the keyset cursor path.
	return new Request(`${context.baseUrl}/v1/me/watched-history?limit=50&page=4`, authHeaders(context, workerIndex, requestIndex, true));
};

const watchedHistoryCursorPage: RequestBuilder = (context, workerIndex, requestIndex) => {
	// Without server-side cursor support nextCursor is empty and this degrades
	// to the first page — the baseline marks that mode explicitly.
	const cursor = context.watchedHistoryCursor;
	const suffix = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";

	return new Request(`${context.baseUrl}/v1/me/watched-history?limit=50${suffix}`, authHeaders(context, workerIndex, requestIndex, true));
};

const watchedInsights: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/me/watched-history/insights?range=30d`, authHeaders(context, workerIndex, requestIndex, true));

const watchlist: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/me/watchlist?limit=24`, authHeaders(context, workerIndex, requestIndex, true));

const unreadCount: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/notifications/unread-count`, authHeaders(context, workerIndex, requestIndex, true));

const deepPage: RequestBuilder = (context, workerIndex, requestIndex) => {
	// Halfway through the catalog, capped at the deepest page the server still
	// accepts (offset 9,984 at limit 24): beyond that the request is rejected
	// before SQL and the scenario would measure a 400, not pagination cost.
	const page = Math.min(Math.max(1, Math.floor(context.seededRows / 24 / 2)), deepestAcceptedPage(24));

	return new Request(`${context.baseUrl}/v1/metadata?limit=24&page=${page}`, authHeaders(context, workerIndex, requestIndex));
};

const projectedBrowse: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(
		`${context.baseUrl}/v1/metadata?limit=24&fields=id,title,type,releaseDate,overview`,
		authHeaders(context, workerIndex, requestIndex),
	);

const filteredBrowse: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(
		`${context.baseUrl}/v1/metadata?limit=24&yearFrom=2020&yearTo=2023&genreIds=genre-1`,
		authHeaders(context, workerIndex, requestIndex),
	);

// ─── Untested catalog / per-profile / admin surfaces ─────────────────────────

const adminHeaders = (context: ScenarioContext, profileId: string): RequestInit => ({
	headers: {
		cookie: context.adminCookie,
		// The admin session owns its own profile; worker profiles belong to the
		// simulated clients and are rejected for that account.
		"x-profile-id": context.adminProfileId || profileId,
		...(context.noCache ? { "cache-control": "no-cache" } : {}),
	},
});

const detailsView: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(
		`${context.baseUrl}/v1/metadata/${context.movieDetailId}/details-view`,
		authHeaders(context, workerIndex, requestIndex, true),
	);

const seasonsList: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/seasons?limit=24&page=1`, authHeaders(context, workerIndex, requestIndex));

const episodesList: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/episodes?limit=24&page=1`, authHeaders(context, workerIndex, requestIndex));

const librariesList: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/libraries?limit=24&page=1`, authHeaders(context, workerIndex, requestIndex));

const libraryDetail: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/libraries/${context.libraryId}`, authHeaders(context, workerIndex, requestIndex));

const seasonDetail: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/seasons/${context.seasonId}`, authHeaders(context, workerIndex, requestIndex));

const episodeDetail: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/episodes/${context.episodeId}`, authHeaders(context, workerIndex, requestIndex));

const personDetail: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/people/${context.personId}`, authHeaders(context, workerIndex, requestIndex));

const genreDetail: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/genres/${context.genreId}`, authHeaders(context, workerIndex, requestIndex));

const genresList: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/genres?limit=50&page=1`, authHeaders(context, workerIndex, requestIndex));

const peopleList: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/people?limit=24&page=1`, authHeaders(context, workerIndex, requestIndex));

const notificationsList: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/notifications?limit=20`, authHeaders(context, workerIndex, requestIndex, true));

const userRatings: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/me/ratings?limit=24`, authHeaders(context, workerIndex, requestIndex, true));

const watchlistStatuses: RequestBuilder = (context, workerIndex, requestIndex) => {
	const ids = [context.movieDetailId, context.tvDetailId, "meta-0000010", "meta-0000020"].join(",");

	return new Request(`${context.baseUrl}/v1/me/watchlist/statuses?ids=${ids}`, authHeaders(context, workerIndex, requestIndex, true));
};

const playbackProgress: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/me/playback-progress/${context.movieDetailId}`, authHeaders(context, workerIndex, requestIndex, true));

const watchedWrapped: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/me/watched-history/wrapped?year=2026`, authHeaders(context, workerIndex, requestIndex, true));

const adminStats: RequestBuilder = (context, workerIndex) =>
	new Request(`${context.baseUrl}/v1/admin/stats`, adminHeaders(context, context.profileIdFor(workerIndex)));

const adminAudit: RequestBuilder = (context, workerIndex) =>
	new Request(`${context.baseUrl}/v1/admin/audit?page=1&limit=20`, adminHeaders(context, context.profileIdFor(workerIndex)));

const adminWorkers: RequestBuilder = (context, workerIndex) =>
	new Request(`${context.baseUrl}/v1/admin/workers`, adminHeaders(context, context.profileIdFor(workerIndex)));

// Breadth over the admin surface that no other scenario touches — every route
// here is a real GET in src/api/routes/admin (verified against the routers).
const ADMIN_BREADTH_PATHS: readonly string[] = [
	"/v1/admin/settings",
	"/v1/admin/users",
	"/v1/admin/logs",
	"/v1/admin/analytics",
	"/v1/admin/live-activity",
	"/v1/admin/processes",
	"/v1/admin/database/backups",
	"/v1/admin/ffmpeg-capabilities",
	"/v1/admin/network/remote-access",
];

const adminBreadth: RequestBuilder = (context, workerIndex, requestIndex) => {
	const path = ADMIN_BREADTH_PATHS[requestIndex % ADMIN_BREADTH_PATHS.length] ?? "/v1/admin/settings";

	return new Request(`${context.baseUrl}${path}`, adminHeaders(context, context.profileIdFor(workerIndex)));
};

// Catalog route groups that had no scenario: list endpoints only (their detail
// ids are not seeded, and a 404 would pollute the error rate).
const collectionsList: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/collections?limit=24`, authHeaders(context, workerIndex, requestIndex));

const companiesList: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/companies?limit=24`, authHeaders(context, workerIndex, requestIndex));

const keywordsList: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/keywords?limit=24`, authHeaders(context, workerIndex, requestIndex));

const providersList: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/providers`, authHeaders(context, workerIndex, requestIndex));

const pluginsList: RequestBuilder = (context, workerIndex, _requestIndex) =>
	new Request(`${context.baseUrl}/v1/plugins`, adminHeaders(context, context.profileIdFor(workerIndex)));

const mediaFilesList: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(`${context.baseUrl}/v1/media-files?limit=24`, authHeaders(context, workerIndex, requestIndex));

// The admin media list's exact shape — root projection skips the widest
// columns in SQL (filePath, formatName) and drops the videoStreams relation.
const mediaFilesProjected: RequestBuilder = (context, workerIndex, requestIndex) =>
	new Request(
		`${context.baseUrl}/v1/media-files?limit=100&fields=id,fileName,filePath,formatName,duration,size,isDefault,qualityTag,source,library,audioStreams,subtitles`,
		authHeaders(context, workerIndex, requestIndex),
	);

const MIX: ReadonlyArray<readonly [RequestBuilder, number]> = [
	[metadataList, 0.35],
	[globalSearch, 0.18],
	[imageServing, 0.12],
	[continueWatching, 0.08],
	[movieDetail, 0.08],
	[tvDetail, 0.05],
	[unreadCount, 0.05],
	[discoverFeed, 0.03],
	[deepPage, 0.02],
];

const pickMixed = weightedMix(MIX);
const mixedTraffic: RequestBuilder = (context, workerIndex, requestIndex) => pickMixed(requestIndex)(context, workerIndex, requestIndex);

interface ScenarioDefinition {
	name: string;
	builder: RequestBuilder;
}

const SCENARIOS: readonly ScenarioDefinition[] = [
	{ name: "GET /v1/health/ready (public baseline)", builder: health },
	{ name: "GET /v1/metadata?limit=24 (catalog browse)", builder: metadataList },
	{ name: "GET /v1/metadata?fields=... (projected browse)", builder: projectedBrowse },
	{ name: "GET /v1/metadata?year+genre (filtered browse)", builder: filteredBrowse },
	{ name: "GET /v1/metadata?limit=24 (deep offset at accepted ceiling)", builder: deepPage },
	{ name: "GET /v1/search (FTS5 search)", builder: globalSearch },
	{ name: "GET /v1/search?q=statr (typo → fuzzy fallback)", builder: typoSearch },
	{ name: "GET /v1/search?q=zzzq (typo → no-match fallback)", builder: typoSearchNoMatch },
	{ name: "GET /v1/metadata/:id (movie detail)", builder: movieDetail },
	{ name: "GET /v1/metadata/:id (tv detail + episodes)", builder: tvDetail },
	{ name: "GET /v1/metadata/:id/similar", builder: similarTitles },
	{ name: "GET /v1/me/continue-watching", builder: continueWatching },
	{ name: "GET /v1/playback-sessions/view/:mediaFileId", builder: playbackView },
	{ name: "GET /v1/playback-sessions/view/:mediaFileId (episode → next)", builder: playbackViewEpisode },
	{ name: "GET /v1/me/playback-suggestions?metadataIds (batch)", builder: batchSuggestions },
	{ name: "GET /v1/me/watched-history?limit=50", builder: watchedHistory },
	{ name: "GET /v1/me/watched-history?page=4 (deep offset)", builder: watchedHistoryDeepPage },
	{ name: "GET /v1/me/watched-history (cursor page)", builder: watchedHistoryCursorPage },
	{ name: "GET /v1/me/watched-history/insights", builder: watchedInsights },
	{ name: "GET /v1/me/watchlist?limit=24", builder: watchlist },
	{ name: "GET /v1/notifications/unread-count", builder: unreadCount },
	{ name: "GET /v1/images/:id?w=342 (Sharp image)", builder: imageServing },
	{ name: "GET /v1/discover (personalized feed)", builder: discoverFeed },
	{ name: "GET /v1/metadata/:id/details-view", builder: detailsView },
	{ name: "GET /v1/seasons?limit=24", builder: seasonsList },
	{ name: "GET /v1/episodes?limit=24", builder: episodesList },
	{ name: "GET /v1/libraries?limit=24", builder: librariesList },
	{ name: "GET /v1/libraries/:id", builder: libraryDetail },
	{ name: "GET /v1/seasons/:id", builder: seasonDetail },
	{ name: "GET /v1/episodes/:id", builder: episodeDetail },
	{ name: "GET /v1/genres?limit=50", builder: genresList },
	{ name: "GET /v1/genres/:id", builder: genreDetail },
	{ name: "GET /v1/people?limit=24", builder: peopleList },
	{ name: "GET /v1/people/:id", builder: personDetail },
	{ name: "GET /v1/notifications?limit=20", builder: notificationsList },
	{ name: "GET /v1/me/ratings?limit=24", builder: userRatings },
	{ name: "GET /v1/me/watchlist/statuses", builder: watchlistStatuses },
	{ name: "GET /v1/me/playback-progress/:metadataId", builder: playbackProgress },
	{ name: "GET /v1/me/watched-history/wrapped", builder: watchedWrapped },
	{ name: "GET /v1/admin/stats (admin)", builder: adminStats },
	{ name: "GET /v1/admin/audit (admin)", builder: adminAudit },
	{ name: "GET /v1/admin/workers (admin)", builder: adminWorkers },
	{ name: "GET /v1/admin/* breadth (admin, 9 routes)", builder: adminBreadth },
	{ name: "GET /v1/collections?limit=24", builder: collectionsList },
	{ name: "GET /v1/companies?limit=24", builder: companiesList },
	{ name: "GET /v1/keywords?limit=24", builder: keywordsList },
	{ name: "GET /v1/providers", builder: providersList },
	{ name: "GET /v1/plugins (admin)", builder: pluginsList },
	{ name: "GET /v1/media-files?limit=24", builder: mediaFilesList },
	{ name: "GET /v1/media-files?limit=100&fields=... (projected)", builder: mediaFilesProjected },
	{
		name: "Mixed traffic (35% browse, 18% search, 12% image, 8% continue+detail, ...)",
		builder: mixedTraffic,
	},
];

/** What `--quick` keeps: one scenario per major path, so a full-process rehearsal stays minutes, not ~40. */
const QUICK_SCENARIO_NAMES = new Set([
	"GET /v1/health/ready (public baseline)",
	"GET /v1/metadata?limit=24 (catalog browse)",
	"GET /v1/metadata?fields=... (projected browse)",
	"GET /v1/search (FTS5 search)",
	"GET /v1/metadata/:id (movie detail)",
	"GET /v1/me/watched-history?limit=50",
	"GET /v1/images/:id?w=342 (Sharp image)",
	"GET /v1/discover (personalized feed)",
	"GET /v1/admin/stats (admin)",
	"Mixed traffic (35% browse, 18% search, 12% image, 8% continue+detail, ...)",
]);

export const meta = { description: "HTTP API throughput & latency (browse, search, images, discover, mixed)" };

const args = suiteArgs();

const serverFixture = suiteServerFixture(args, { workerCount: WORKER_IDENTITIES });

const SESSION_COOKIE_PATTERN = /^(?:__Secure-|__Host-)?better-auth\.session_token=/;

const BATCH_SUGGESTION_IDS = [
	"meta-0000001",
	"meta-0000000",
	"meta-0000010",
	"meta-0000020",
	"meta-0000030",
	"meta-0000040",
	"meta-0000050",
	"meta-0000060",
	"meta-0000070",
	"meta-0000080",
	"meta-0000090",
	"meta-0000100",
].join(",");

/** Everything the request builders need from the server, before cache and cursor options are applied. */
interface ContextSeed {
	baseUrl: string;
	cookies: readonly string[];
	adminCookie: string;
	adminProfileId: string;
	profileIdFor: (workerIndex: number) => string;
	imageId: string;
	movieDetailId: string;
	tvDetailId: string;
	mediaFileId: string;
	libraryId: string;
	seasonId: string;
	episodeId: string;
	genreId: string;
	personId: string;
	seededRows: number;
}

function defaultSeed(runArgs: BenchmarkArgs): ContextSeed {
	return {
		baseUrl: runArgs.baseUrl ?? "",
		cookies: [],
		adminCookie: "",
		adminProfileId: "",
		profileIdFor: defaultProfileIdFor,
		imageId: "img-benchmark",
		movieDetailId: "meta-0000001",
		tvDetailId: "meta-0000000",
		mediaFileId: "mf-meta-0000001",
		libraryId: "lib-benchmark",
		seasonId: "season-0-0",
		episodeId: "ep-0-0-0",
		genreId: "genre-1",
		personId: "person-0",
		seededRows: runArgs.rows,
	};
}

function makeContext(seed: ContextSeed, watchedHistoryCursor: string, noCache: boolean): ScenarioContext {
	return { ...seed, noCache, watchedHistoryCursor, batchSuggestionIds: BATCH_SUGGESTION_IDS };
}

function assertSessions(seed: ContextSeed): void {
	if (seed.cookies.length !== WORKER_IDENTITIES) {
		throw new Error(`[http] expected ${WORKER_IDENTITIES} client identities, got ${seed.cookies.length}`);
	}
	for (const [index, cookie] of seed.cookies.entries()) {
		if (!SESSION_COOKIE_PATTERN.test(cookie)) throw new Error(`[http] worker ${index} has no better-auth session cookie`);
	}
	if (!SESSION_COOKIE_PATTERN.test(seed.adminCookie)) {
		throw new Error(`[http] admin has no better-auth session cookie (got "${seed.adminCookie.slice(0, 80)}")`);
	}
	if (!seed.adminProfileId) throw new Error("[http] admin profile id is missing");
}

async function resolveWatchedHistoryCursor(seed: ContextSeed): Promise<string> {
	const response = await fetch(`${seed.baseUrl}/v1/me/watched-history?limit=50`, {
		headers: { cookie: seed.cookies[0] ?? "", "x-profile-id": seed.profileIdFor(0) },
	});
	if (!response.ok) {
		await response.arrayBuffer();

		return "";
	}
	const body: unknown = await response.json();
	const nextCursor: unknown = typeof body === "object" && body !== null ? (body as { nextCursor?: unknown }).nextCursor : undefined;

	return typeof nextCursor === "string" ? nextCursor : "";
}

function managedSeed(managed: ManagedServer): ContextSeed {
	return {
		baseUrl: managed.baseUrl,
		cookies: managed.workerCookies,
		adminCookie: managed.cookie,
		adminProfileId: managed.adminProfileId,
		profileIdFor: (index) => managed.profileIdFor(index),
		imageId: managed.benchmarkImageId,
		movieDetailId: managed.benchmarkMovieDetailId,
		tvDetailId: managed.benchmarkTvDetailId,
		mediaFileId: managed.benchmarkMediaFileId,
		libraryId: managed.benchmarkLibraryId,
		seasonId: managed.benchmarkSeasonId,
		episodeId: managed.benchmarkEpisodeId,
		genreId: managed.benchmarkGenreId,
		personId: managed.benchmarkPersonId,
		seededRows: managed.seededRows,
	};
}

async function managedContext(runArgs: BenchmarkArgs): Promise<{ context: ScenarioContext; managedServer: ManagedServer }> {
	const managed = await serverFixture();
	const seed = managedSeed(managed);
	assertSessions(seed);
	console.log(`[http] server ready with ${seed.cookies.length} client identities and ${seed.seededRows} catalog rows`);
	console.log(`[http] server root ${managed.rootDir} (isolated temp DB), commit ${currentCommit()}`);

	const cursor = await resolveWatchedHistoryCursor(seed);
	console.log(`[http] watched-history cursor: ${cursor ? "resolved" : "unavailable (first-page mode)"}`);
	if (runArgs.noCache) {
		const namedCaches = assertColdCacheStats(await fetchCacheStats(managed, seed.adminCookie), "before HTTP matrix");
		console.log(`[http] cold-cache integrity: 0 hits, 0 entries across ${namedCaches} named caches`);
	}

	return { context: makeContext(seed, cursor, runArgs.noCache), managedServer: managed };
}

/** One request per scenario before measuring: a broken session must fail setup, not silently skew the matrix. */
async function assertScenarioAccess(context: ScenarioContext, scenarios: readonly ScenarioDefinition[]): Promise<void> {
	for (const scenario of scenarios) {
		const response = await fetch(scenario.builder(context, 0, 0));
		await response.arrayBuffer();
		if (!response.ok) throw new Error(`[http] setup request failed for ${scenario.name}: HTTP ${response.status}`);
	}

	console.log(`[http] setup verified ${scenarios.length}/${scenarios.length} scenarios with worker + admin sessions`);
}

function logFirstFailures(): (response: Response) => boolean {
	const logged = new Set<string>();

	return (response) => {
		if (!response.ok && logged.size < 20) {
			const key = `${response.status} ${new URL(response.url).pathname}`;
			if (!logged.has(key)) {
				logged.add(key);
				console.warn(`[http] non-2xx response: ${key}`);
			}
		}

		return response.ok;
	};
}

async function measureScenarios(
	context: ScenarioContext,
	scenarios: readonly ScenarioDefinition[],
	runArgs: BenchmarkArgs,
): Promise<HttpScenarioResult[]> {
	return await runScenarioMatrix({
		suite: "http",
		unit: "req/s",
		scenarios: toScenarioEntries(scenarios, context, { accept: logFirstFailures() }),
		concurrency: runArgs.concurrency,
		warmupMs: runArgs.warmupMs,
		durationMs: runArgs.durationMs,
		...(runArgs.arrivalRate === undefined ? {} : { mode: "open" as const, arrivalRate: runArgs.arrivalRate }),
	});
}

function taskData(
	results: readonly HttpScenarioResult[],
	context: ScenarioContext,
	runArgs: BenchmarkArgs,
	managedServer: ManagedServer | undefined,
) {
	return {
		metrics: httpScenarioMetrics(results),
		scenarios: results,
		run: {
			commit: currentCommit(),
			rows: context.seededRows,
			concurrency: runArgs.concurrency,
			warmupMs: runArgs.warmupMs,
			durationMs: runArgs.durationMs,
			workerIdentities: context.cookies.length,
			serverRoot: managedServer?.rootDir ?? "",
		},
	};
}

task("http: scenarios", async () => {
	const setup: { context: ScenarioContext; managedServer?: ManagedServer } = args.baseUrl
		? { context: makeContext(defaultSeed(args), "", args.noCache) }
		: await managedContext(args);
	const quick = args.flags.quick !== undefined && args.flags.quick !== false && args.flags.quick !== "false";
	const selected = args.scenario ? SCENARIOS.filter((scenario) => scenario.name.includes(args.scenario ?? "")) : SCENARIOS;
	const scenarios = quick ? selected.filter((scenario) => QUICK_SCENARIO_NAMES.has(scenario.name)) : selected;
	const quickConcurrency = quick ? args.concurrency.filter((level) => level <= 10) : args.concurrency;
	const runArgs: BenchmarkArgs = { ...args, concurrency: quickConcurrency.length > 0 ? quickConcurrency : [1] };
	if (setup.managedServer) await assertScenarioAccess(setup.context, scenarios);
	if (args.baseUrl) console.log(`[http] targeting external server at ${args.baseUrl}`);
	console.log(`[http] deep page: limit=24 page=${deepestAcceptedPage(24)} (offset ${deepestAcceptedOffset(24)})`);
	if (quick) console.log(`[http] quick: ${scenarios.length} scenarios × concurrency ${runArgs.concurrency.join(",")}`);

	const results = await measureScenarios(setup.context, scenarios, runArgs);
	printHttpResults(results);

	if (args.noCache && setup.managedServer) {
		const namedCaches = assertColdCacheStats(await fetchCacheStats(setup.managedServer, setup.context.adminCookie), "after HTTP matrix");
		console.log(`[http] cold-cache integrity after measurement: 0 hits, 0 entries across ${namedCaches} named caches`);
	}

	return { ok: true, data: taskData(results, setup.context, runArgs, setup.managedServer) };
});

interface AcceptEncodingProbe {
	status: number;
	contentEncoding: string;
	/** Bytes on the wire: the server's `content-length` (compressed size when encoded). */
	wireBytes: number;
	/** Bytes after fetch decoded the body. */
	decodedBytes: number;
}

/**
 * Accept-Encoding audit, not a throughput unit: the same large catalog page is
 * fetched with an explicit `br, gzip` offer and with `identity`, and the wire
 * size (`content-length`) is compared with the decoded size. Pins that the HTTP
 * matrix really exercises the compression path and that `identity` turns it off.
 */
task("http: accept-encoding bytes (encoded vs identity)", async () => {
	if (args.baseUrl) {
		console.log("[http] accept-encoding audit needs managed identities; external --url run skips it");

		return { ok: true, data: { skipped: "external server has no managed session" } };
	}

	const managed = await serverFixture();
	const context = makeContext(managedSeed(managed), "", false);
	const path = "/v1/metadata?limit=100";

	async function probe(acceptEncoding: string): Promise<AcceptEncodingProbe> {
		const headers = new Headers(authHeaders(context, 0, 0).headers);
		headers.set("accept-encoding", acceptEncoding);
		// Bypass the server body cache so both probes negotiate afresh.
		headers.set("cache-control", "no-cache");
		const response = await fetch(`${context.baseUrl}${path}`, { headers });
		const body = await response.arrayBuffer();

		return {
			status: response.status,
			contentEncoding: response.headers.get("content-encoding") ?? "identity",
			wireBytes: Number(response.headers.get("content-length") ?? body.byteLength),
			decodedBytes: body.byteLength,
		};
	}

	const encoded = await probe("br, gzip");
	const identity = await probe("identity");
	printTable(
		`Accept-Encoding on ${path} (single request, not throughput)`,
		["accept-encoding", "content-encoding", "wire bytes", "decoded bytes", "ratio"],
		[
			[
				"br, gzip",
				encoded.contentEncoding,
				String(encoded.wireBytes),
				String(encoded.decodedBytes),
				(encoded.wireBytes / Math.max(encoded.decodedBytes, 1)).toFixed(2),
			],
			["identity", identity.contentEncoding, String(identity.wireBytes), String(identity.decodedBytes), "1.00"],
		],
	);

	if (encoded.status !== 200 || identity.status !== 200) {
		throw new Error(`[http] accept-encoding probe failed: encoded HTTP ${encoded.status}, identity HTTP ${identity.status}`);
	}
	if (encoded.contentEncoding === "identity" || encoded.wireBytes >= encoded.decodedBytes) {
		throw new Error(
			`[http] the br/gzip offer was not compressed (${encoded.contentEncoding}, ${encoded.wireBytes}/${encoded.decodedBytes})`,
		);
	}
	if (identity.contentEncoding !== "identity" || identity.wireBytes !== identity.decodedBytes) {
		throw new Error(`[http] identity was compressed (${identity.contentEncoding}, ${identity.wireBytes}/${identity.decodedBytes})`);
	}

	return { ok: true, data: { encoded, identity } };
});

/**
 * Fail-fast audit, not a throughput unit: one request one row past the ceiling
 * must be refused with the stable code before any catalog read. Reported as a
 * single latency observation and never folded into the req/s matrix.
 */
task("http: offset ceiling rejected (fail-fast)", async () => {
	if (args.baseUrl) {
		console.log("[http] offset-ceiling audit needs managed identities; external --url run skips it");

		return { ok: true, data: { skipped: "external server has no managed session" } };
	}

	const managed = await serverFixture();
	const context = makeContext(managedSeed(managed), "", true);
	const offset = maxAcceptedOffset + 1;
	const started = performance.now();
	const response = await fetch(`${context.baseUrl}/v1/metadata?limit=1&page=${offset + 1}`, authHeaders(context, 0, 0));
	const body: unknown = await response.json();
	const elapsedMs = Math.round((performance.now() - started) * 100) / 100;
	const code = typeof body === "object" && body !== null ? (body as { code?: unknown }).code : undefined;
	const params =
		typeof body === "object" && body !== null ? ((body as { params?: { offset?: unknown; maxOffset?: unknown } }).params ?? {}) : {};

	if (response.status !== 400 || code !== "validation.pagination_offset_exceeded") {
		throw new Error(`[http] offset ceiling not enforced: HTTP ${response.status}, code ${String(code)}`);
	}
	if (params.offset !== offset || params.maxOffset !== maxAcceptedOffset) {
		throw new Error(`[http] offset ceiling params mismatch: ${JSON.stringify(params)}`);
	}

	printTable(
		"Offset ceiling (single request, not throughput)",
		["page", "offset", "maxOffset", "status", "code", "ms"],
		[[String(offset + 1), String(offset), String(maxAcceptedOffset), String(response.status), code, String(elapsedMs)]],
	);

	return { ok: true, data: { offset, maxOffset: maxAcceptedOffset, status: response.status, code, elapsedMs } };
});
