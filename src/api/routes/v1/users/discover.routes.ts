import {
	DISCOVER_INCLUDES,
	DiscoverListQuerySchema,
	type DiscoverSection,
	type DiscoverTitles,
	type IncludeQuery,
	IncludeQuerySchema,
	MetadataImageTypesQuerySchema,
	MetadataListItemSchema,
	RandomPickQuerySchema,
	RandomPickSchema,
	RECOMMENDATION_INCLUDES,
	RecommendationReasonSchema,
	Top10ItemSchema,
	Top10QuerySchema,
	Top10ResponseSchema,
	UpcomingPageSchema,
	UpcomingQuerySchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { cached } from "@/api/middleware/cache/response-cache.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { BoundedNumeric, commonModel, FieldsSchema, projectedResponseSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { requireProfileId } from "@/api/utils/access-context.utils";
import { parseMetadataIncludes, pruneMetadataRow, withMetadataState } from "@/services/catalog/metadata/records/metadata-state.reader";
import { pickRandom } from "@/services/users/discover/discover-random.service";
import { discoverTop10Service, TOP10_CACHE_MAX_AGE_SECONDS } from "@/services/users/discover/discover-top10.service";
import { getUpcomingPage } from "@/services/users/discover/discover-upcoming.service";
import { discoverService } from "@/services/users/discover/discover.service";

/** The row fragments every discover list accepts; each is off by default, so a row is the title core unless asked. */
const DISCOVER_INCLUDE_NAMES: ReadonlySet<string> = new Set(DISCOVER_INCLUDES);
const RECOMMENDATION_INCLUDE_NAMES: ReadonlySet<string> = new Set(RECOMMENDATION_INCLUDES);

interface SectionQuery {
	limit?: number | undefined;
	fields?: string | undefined;
	imageTypes?: string | undefined;
	include?: IncludeQuery["include"];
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
	allowedIncludes: ReadonlySet<string>,
): Promise<DiscoverTitles> {
	const includes = parseMetadataIncludes(query.include, allowedIncludes);
	const wanted = Array.isArray(sections) ? sections : [sections];
	const result = await discoverService.getDiscoverViewWithMeta(
		{
			sections: wanted,
			...(query.limit === undefined ? {} : { limit: query.limit }),
			...(query.fields === undefined ? {} : { fields: query.fields }),
			...(query.imageTypes === undefined ? {} : { imageTypes: query.imageTypes }),
		},
		profileId,
	);
	if (result.stale) set.headers["X-Discover-Stale"] = "1";
	const rows = wanted.flatMap((section) => result.view[section] ?? []);
	const merged = Array.isArray(sections) ? mergeRecent(rows, query.limit) : rows;
	const data = merged.map((row) => pruneMetadataRow(row, includes));
	const page = includes.has("reasons") ? { data, reasons: result.view.recommendationReasons ?? [] } : { data };

	if (!includes.has("state") || profileId === undefined) return page;

	return await withMetadataState(page, profileId);
}

function addedAt(row: object): string {
	return "latestMediaCreatedAt" in row && typeof row.latestMediaCreatedAt === "string" ? row.latestMediaCreatedAt : "";
}

/** Movies and shows merged newest first (by `latestMediaCreatedAt` when it is selected), cut to the limit. */
function mergeRecent<T extends object>(rows: T[], limit: number | undefined): T[] {
	return rows.toSorted((a, b) => addedAt(b).localeCompare(addedAt(a))).slice(0, limit ?? 10);
}

const DiscoverTitlesProjectedSchema = t.Object({
	data: t.Array(projectedResponseSchema(MetadataListItemSchema)),
	reasons: t.Optional(t.Array(RecommendationReasonSchema)),
});

const Top10ProjectedSchema = t.Object({
	...Top10ResponseSchema.properties,
	items: t.Array(t.Object({ ...Top10ItemSchema.properties, metadata: projectedResponseSchema(MetadataListItemSchema) })),
});

const DiscoverListRequestSchema = t.Composite([
	t.Omit(DiscoverListQuerySchema, ["include", "limit"]),
	t.Object({ limit: t.Optional(BoundedNumeric(1, 50, 10)) }),
	FieldsSchema,
	MetadataImageTypesQuerySchema,
	IncludeQuerySchema,
]);

const Top10RequestSchema = t.Composite([
	t.Omit(Top10QuerySchema, ["include", "fields", "limit"]),
	t.Object({ limit: t.Optional(BoundedNumeric(1, 50, 10)) }),
	FieldsSchema,
	IncludeQuerySchema,
]);

const UpcomingRequestSchema = t.Composite([
	t.Omit(UpcomingQuerySchema, ["limit"]),
	t.Object({ limit: t.Optional(BoundedNumeric(1, 50, 20)) }),
]);

export const discoverRoutes = new Elysia({
	prefix: "/discover",
	tags: ["Discover"],
})
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.model({
		"discover.titles.response": t.Unsafe<DiscoverTitles>(DiscoverTitlesProjectedSchema),
		"discover.top10.response": t.Unsafe<(typeof Top10ResponseSchema)["static"]>(Top10ProjectedSchema),
	})
	.guard({ auth: true, profileRequired: true })
	.get(
		"/recommendations",
		({ query, profile, set }) => listSection(recommendationSection(query.type), query, profile?.id, set, RECOMMENDATION_INCLUDE_NAMES),
		{
			rateLimit: routeLimit("discover-recommendations", 90),
			query: DiscoverListRequestSchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 200: "discover.titles.response" },
			...cached({ maxAge: 60, private: true }),
			detail: {
				operationId: "listRecommendations",
				summary: "List recommended titles",
				description:
					"Titles recommended to the active profile, best first. Rows are the title core by default; `type` limits the list to movies or shows, `include=images`/`genres` add that fragment and `include=state` the active profile's `state` to each row, and `include=reasons` adds one reason per title. A list built from a stale snapshot carries `X-Discover-Stale: 1`.",
			},
		},
	)
	.get("/trending", ({ query, profile, set }) => listSection("trending", query, profile?.id, set, DISCOVER_INCLUDE_NAMES), {
		rateLimit: routeLimit("discover-trending", 30),
		query: DiscoverListRequestSchema,
		response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 200: "discover.titles.response" },
		...cached({ maxAge: 60, private: true }),
		detail: {
			operationId: "listTrendingTitles",
			summary: "List trending titles",
			description:
				"Titles most reached by viewers on this server, visible to the active profile. Rows are the title core by default; `include=images`/`genres` add that fragment and `include=state` the active profile's `state` to each row.",
		},
	})
	.get(
		"/recently-added",
		({ query, profile, set }) => listSection(recentSection(query.type), query, profile?.id, set, DISCOVER_INCLUDE_NAMES),
		{
			rateLimit: routeLimit("discover-recently-added", 60),
			query: DiscoverListRequestSchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 200: "discover.titles.response" },
			...cached({ maxAge: 60, private: true }),
			detail: {
				operationId: "listRecentlyAddedTitles",
				summary: "List recently added titles",
				description:
					"Titles whose media was added most recently, with `newContent` and `latestMediaCreatedAt` call-outs. Rows are the title core by default; `type` limits the list to movies or shows, both kinds are merged newest first when omitted, and `include=images`/`genres` add that fragment while `include=state` adds the active profile's `state` to each row.",
			},
		},
	)
	.get(
		"/popular",
		async ({ query, profile }) => {
			const includes = parseMetadataIncludes(query.include, DISCOVER_INCLUDE_NAMES);
			const result = await discoverTop10Service.getTop10(
				{
					window: query.window ?? "week",
					type: query.type,
					limit: query.limit,
					fields: query.fields,
					imageTypes: query.imageTypes,
					included: includes,
				},
				undefined,
				profile?.id,
			);
			const pruned = {
				...result,
				items: result.items.map((item) => ({ ...item, metadata: pruneMetadataRow(item.metadata, includes) })),
			};
			if (!includes.has("state") || profile?.id === undefined) return pruned;

			const withState = await withMetadataState({ data: pruned.items.map((item) => item.metadata) }, profile.id);
			const items = pruned.items.map((item, index) => ({ ...item, metadata: withState.data[index] ?? item.metadata }));

			return { ...pruned, items };
		},
		{
			rateLimit: routeLimit("discover-top10", 30),
			query: Top10RequestSchema,
			response: { ...ROUTE_ERRORS.VALIDATED, 200: "discover.top10.response" },
			...cached({ maxAge: TOP10_CACHE_MAX_AGE_SECONDS, private: true }),
			detail: {
				operationId: "listPopularTitles",
				summary: "List the most played titles",
				description:
					"Server-wide top 10 by completed plays in the trailing week or month, with metadata cards visible to the active profile. Cards are the title core by default; `fields` projects each card, and `include=images`/`genres` add that fragment while `include=state` adds the active profile's `state` to each card.",
			},
		},
	)
	.get("/random", ({ query, profile, request }) => pickRandom(query, requireProfileId(profile), request.signal), {
		rateLimit: routeLimit("discover-random", 30),
		query: RandomPickQuerySchema,
		response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 200: RandomPickSchema },
		detail: {
			operationId: "getDiscoverRandom",
			summary: "Pick a random playable title or episode",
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
		query: UpcomingRequestSchema,
		response: { ...ROUTE_ERRORS.VALIDATED, 200: UpcomingPageSchema },
		detail: {
			operationId: "listCalendar",
			summary: "Read the release calendar",
			description:
				"Paginated calendar of movies and episodes with release or air dates in a UTC date range, limited to libraries with media for the title.",
		},
	});
