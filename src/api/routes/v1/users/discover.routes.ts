import { ProjectedResponseSchema } from "@reelvault/sdk";
import {
	DiscoverListQuerySchema,
	type DiscoverSection,
	type DiscoverTitles,
	DiscoverTitlesSchema,
	RandomPickQuerySchema,
	RandomPickSchema,
	Top10QuerySchema,
	Top10ResponseSchema,
	UpcomingPageSchema,
	UpcomingQuerySchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { cached } from "@/api/middleware/cache/response-cache.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, FieldsSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { requireProfileId } from "@/api/utils/access-context.utils";
import { discoverService } from "@/services/users/discover/discover.service";
import { pickRandom } from "@/services/users/discover/discover-random.service";
import { discoverTop10Service, TOP10_CACHE_MAX_AGE_SECONDS } from "@/services/users/discover/discover-top10.service";
import { getUpcomingPage } from "@/services/users/discover/discover-upcoming.service";

interface SectionQuery {
	limit?: number | undefined;
	fields?: string | undefined;
}

function recommendationSection(type: "movie" | "tv_show" | undefined): DiscoverSection {
	if (type === "movie") return "recommendedMovies";
	if (type === "tv_show") return "recommendedShows";

	return "recommendations";
}

function recentSection(type: "movie" | "tv_show" | undefined): DiscoverSection | DiscoverSection[] {
	if (type === "movie") return "recentlyAddedMovies";
	if (type === "tv_show") return "recentlyAddedShows";

	return ["recentlyAddedMovies", "recentlyAddedShows"];
}

/** One discover list: the section rows of the cached per-profile view, with the staleness header. */
async function listSection(
	sections: DiscoverSection | DiscoverSection[],
	query: SectionQuery,
	profileId: string | undefined,
	set: { headers: Record<string, string | number | undefined> },
	withReasons: boolean,
): Promise<DiscoverTitles> {
	const wanted = Array.isArray(sections) ? sections : [sections];
	const result = await discoverService.getDiscoverViewWithMeta(
		{
			sections: wanted,
			...(query.limit === undefined ? {} : { limit: query.limit }),
			...(query.fields === undefined ? {} : { fields: query.fields }),
		},
		profileId,
	);
	if (result.stale) set.headers["X-Discover-Stale"] = "1";
	const rows = wanted.flatMap((section) => result.view[section] ?? []);
	const data = Array.isArray(sections) ? mergeRecent(rows, query.limit) : rows;

	return withReasons ? { data, reasons: result.view.recommendationReasons ?? [] } : { data };
}

function addedAt(row: object): string {
	return "latestMediaCreatedAt" in row && typeof row.latestMediaCreatedAt === "string" ? row.latestMediaCreatedAt : "";
}

/** Movies and shows merged newest first (by `latestMediaCreatedAt` when it is selected), cut to the limit. */
function mergeRecent<T extends object>(rows: T[], limit: number | undefined): T[] {
	return rows.toSorted((a, b) => addedAt(b).localeCompare(addedAt(a))).slice(0, limit ?? 10);
}

export const discoverRoutes = new Elysia({
	prefix: "/discover",
	tags: ["Discover"],
})
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.model({
		"discover.titles.response": ProjectedResponseSchema(DiscoverTitlesSchema),
		"discover.top10.response": ProjectedResponseSchema(Top10ResponseSchema),
	})
	.guard({ auth: true, profileRequired: true })
	.get(
		"/recommendations",
		({ query, profile, set }) => listSection(recommendationSection(query.type), query, profile?.id, set, query.include === "reasons"),
		{
			rateLimit: routeLimit("discover-recommendations", 90),
			query: t.Composite([DiscoverListQuerySchema, FieldsSchema]),
			response: { ...ROUTE_ERRORS.AUTH, 200: "discover.titles.response" },
			...cached({ maxAge: 60, private: true }),
			detail: {
				operationId: "listRecommendations",
				summary: "List recommended titles",
				description:
					"Titles recommended to the active profile, best first. `type` limits the list to movies or shows; `include=reasons` adds one reason per title. A list built from a stale snapshot carries `X-Discover-Stale: 1`.",
			},
		},
	)
	.get("/trending", ({ query, profile, set }) => listSection("trending", query, profile?.id, set, false), {
		rateLimit: routeLimit("discover-trending", 30),
		query: t.Composite([t.Omit(DiscoverListQuerySchema, ["include"]), FieldsSchema]),
		response: { ...ROUTE_ERRORS.AUTH, 200: "discover.titles.response" },
		...cached({ maxAge: 60, private: true }),
		detail: {
			operationId: "listTrendingTitles",
			summary: "List trending titles",
			description: "Titles most reached by viewers on this server, visible to the active profile.",
		},
	})
	.get("/recently-added", ({ query, profile, set }) => listSection(recentSection(query.type), query, profile?.id, set, false), {
		rateLimit: routeLimit("discover-recently-added", 60),
		query: t.Composite([t.Omit(DiscoverListQuerySchema, ["include"]), FieldsSchema]),
		response: { ...ROUTE_ERRORS.AUTH, 200: "discover.titles.response" },
		...cached({ maxAge: 60, private: true }),
		detail: {
			operationId: "listRecentlyAddedTitles",
			summary: "List recently added titles",
			description:
				"Titles whose media was added most recently, with `newContent` and `latestMediaCreatedAt` call-outs. `type` limits the list to movies or shows; both kinds are merged, newest first, when omitted.",
		},
	})
	.get(
		"/popular",
		({ query, profile }) => discoverTop10Service.getTop10({ ...query, window: query.window ?? "week" }, undefined, profile?.id),
		{
			rateLimit: routeLimit("discover-top10", 30),
			query: Top10QuerySchema,
			response: { ...ROUTE_ERRORS.VALIDATED, 200: "discover.top10.response" },
			...cached({ maxAge: TOP10_CACHE_MAX_AGE_SECONDS, private: true }),
			detail: {
				operationId: "listPopularTitles",
				summary: "List the most played titles",
				description:
					"Server-wide top 10 by completed plays in the trailing week or month, with metadata cards visible to the active profile.",
			},
		},
	)
	.get("/random", ({ query, profile, request }) => pickRandom(query, requireProfileId(profile), request.signal), {
		rateLimit: routeLimit("discover-random", 30),
		query: RandomPickQuerySchema,
		response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 200: RandomPickSchema },
		detail: {
			description:
				"Pick one playable title or episode from accessible libraries, optionally excluding what the active profile has watched.",
		},
	});

/** The release calendar: movies and episodes by release or air date. */
export const calendarRoutes = new Elysia({ prefix: "/calendar", tags: ["Discover"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.guard({ auth: true, profileRequired: true })
	.get("/", ({ query, request, profile }) => getUpcomingPage(query, request.signal, profile?.id), {
		rateLimit: routeLimit("discover-upcoming", 30),
		query: UpcomingQuerySchema,
		response: { ...ROUTE_ERRORS.VALIDATED, 200: UpcomingPageSchema },
		detail: {
			operationId: "listCalendar",
			summary: "Read the release calendar",
			description:
				"Paginated calendar of movies and episodes with release or air dates in a UTC date range, limited to libraries with media for the title.",
		},
	});
