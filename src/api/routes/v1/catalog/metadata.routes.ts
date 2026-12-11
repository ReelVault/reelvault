import {
	BulkDeleteBodySchema,
	BulkDeleteResultSchema,
	BulkRefreshBodySchema,
	BulkRefreshResultSchema,
	CreateMetadataSchema,
	EpisodeNeighborsResponseSchema,
	FacetResultsSchema,
	GlobalSearchResponseSchema,
	LinkMetadataProviderSchema,
	MetadataFiltersSchema,
	MetadataGroupingSchema,
	MetadataSortingSchema,
	MetadataStatusesResponseSchema,
	PageResponseSchema,
	ProjectedResponseSchema,
	RematchMetadataSchema,
	SeriesProgressResponseSchema,
	SuccessResponseSchema,
	UpdateMetadataSchema,
	UpNextQuerySchema,
	UpNextResponseSchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { cached } from "@/api/middleware/cache/response-cache.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { CatalogImageOptionSchema, CatalogImageTypeSchema, SelectCatalogImageSchema } from "@/api/schemas/catalog/metadata-image.schema";
import { metadataWithRelationAndContentRatingSchema } from "@/api/schemas/catalog/metadata-write-fields.schema";
import {
	ClampedNumeric,
	commonModel,
	cursorListQuerySchema,
	FieldsSchema,
	PaginationSchema,
	ROUTE_ERRORS,
} from "@/api/schemas/common/common.schema";
import { EpisodeIdParams, MetadataIdParams } from "@/api/schemas/common/route-params.schema";
import { DetailsViewWithSpecialsResponseSchema } from "@/api/schemas/playback/series-preferences.schema";
import { manualViewingBodySchema, titleHistoryQuerySchema, titleHistoryResponseSchema } from "@/api/schemas/users/title-history.schema";
import { requireProfileId } from "@/api/utils/access-context.utils";
import { actorContext } from "@/api/utils/audit-context.utils";
import { withEtagResponse } from "@/api/utils/etag.utils";
import { MAX_REQUEST_BODY_BYTES } from "@/config/server/server.constants";
import { toResourceActionContext } from "@/services/auth/permissions/resource-actions.service";
import { metadataService } from "@/services/catalog/metadata/metadata.service";
import { episodeQueueService } from "@/services/playback/queue/episode-queue.service";
import { serverCapabilitiesService } from "@/services/server/server-capabilities.service";
import { titleHistoryService } from "@/services/users/history/title-history.service";

const GlobalSearchQuerySchema = t.Object({
	q: t.String({ minLength: 2, maxLength: 200 }),
	limit: t.Optional(ClampedNumeric(1, 20)),
});

/** Opt-in sections of the details view; the six named here are the whole contract. */
const DetailsViewIncludeSchema = t.Union([
	t.Literal("similar"),
	t.Literal("collection"),
	t.Literal("mediaFiles"),
	t.Literal("seasons"),
	t.Literal("smartPlay"),
	t.Literal("userState"),
]);
const DetailsViewQuerySchema = t.Composite([
	FieldsSchema,
	t.Object({ include: t.Optional(t.Array(DetailsViewIncludeSchema, { minItems: 1, maxItems: 6 })) }),
]);

/**
 * List filters plus the bounded facet list. The names themselves are checked by the
 * service: SDK `NameListSchema` makes TypeBox throw a transform-decode error (a 500)
 * for an invalid name instead of a validation error, so only the shape lives here.
 */
const MetadataFacetsQuerySchema = t.Composite([
	MetadataFiltersSchema,
	t.Object({
		facets: t.Optional(
			t.Union([t.String({ minLength: 1, maxLength: 649 }), t.Array(t.String({ minLength: 1, maxLength: 64 }), { maxItems: 10 })]),
		),
	}),
]);

/**
 * `unwatchedFirst` is a sort modifier, not a filter: the watched-status filter
 * hides watched titles instead of ordering them behind the unwatched ones.
 */
const metadataListBaseQuerySchema = cursorListQuerySchema({ filters: MetadataFiltersSchema, sorting: MetadataSortingSchema });
const MetadataListQuerySchema = t.Object({
	...metadataListBaseQuerySchema.properties,
	...MetadataGroupingSchema.properties,
});

/** Group counts travel with the page so the client never groups a full catalog list itself. */
const MetadataListSchema = PageResponseSchema(ProjectedResponseSchema(metadataWithRelationAndContentRatingSchema));

export const metadataRoutes = new Elysia({
	prefix: "/metadata",
	tags: ["Metadata"],
})
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.model({
		"metadata.schema": ProjectedResponseSchema(metadataWithRelationAndContentRatingSchema),
		"metadata.paginated.schema": MetadataListSchema,
		"metadata.details-view": ProjectedResponseSchema(DetailsViewWithSpecialsResponseSchema),
		"metadata.create.body": CreateMetadataSchema,
		"metadata.update.body": UpdateMetadataSchema,
		"metadata.statuses": MetadataStatusesResponseSchema,
		"metadata.history.response": titleHistoryResponseSchema,
		"metadata.history.create.body": manualViewingBodySchema,
	})
	.guard({ auth: true, profileUnlessOpenAccount: true })
	.get("/", async ({ query, profile }) => await metadataService.getAll(query, profile?.id), {
		query: MetadataListQuerySchema,
		response: { ...ROUTE_ERRORS.AUTH, 200: "metadata.paginated.schema" },
		...cached({ maxAge: 60, private: true }),
		detail: {
			description:
				"Retrieve a paginated list of metadata entries for movies and TV shows. `q` is the existing FTS5 prefix/title search; `groupBy=decade|genre` returns whole-result group counts in `groups` and orders the page by group, and `foldersFirst=true` orders by library path before the requested sort.",
		},
	})
	.get("/facets", async ({ query, profile }) => await metadataService.getFacets(query, profile?.id), {
		rateLimit: routeLimit("metadata-facets", 30),
		query: MetadataFacetsQuerySchema,
		response: { ...ROUTE_ERRORS.VALIDATED, 200: FacetResultsSchema },
		...cached({ maxAge: 60, private: true }),
		detail: {
			description:
				"Count titles per facet value for the supplied filters. Each facet ignores its own filter; watched and rating counts use the active profile.",
		},
	})
	.get("/statuses", async () => await metadataService.getStatuses(), {
		response: { ...ROUTE_ERRORS.AUTH, 200: "metadata.statuses" },
		...cached({ maxAge: 300, private: true }),
		detail: {
			description: "Distinct status values of the catalog (for example Ended or Returning Series), for the status filter.",
		},
	})
	.get("/search/global", async ({ query, profile }) => await metadataService.searchGlobal(query.q, query.limit, profile?.id), {
		rateLimit: routeLimit("metadata-global-search", 60),
		...cached({ maxAge: 30, private: true }),
		query: GlobalSearchQuerySchema,
		response: { ...ROUTE_ERRORS.AUTH, 200: GlobalSearchResponseSchema },
		detail: {
			deprecated: true,
			description: "Deprecated: use GET /v1/search. Searches titles, people, collections and genres in one request.",
		},
	})
	.post(
		"/",
		async ({ body, query, user, request, status }) =>
			status(201, await metadataService.create(body, query, actorContext({ user, request }))),
		{
			rateLimit: routeLimit("metadata-create", 10),
			adminOnly: true,
			body: "metadata.create.body",
			query: "fields.schema",
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 201: "metadata.schema" },
			detail: {
				description: "Add a new metadata entry to the system.",
			},
		},
	)
	.get(
		"/:metadataId/images/options",
		async ({ params, profile }) => await metadataService.getImageOptions(params.metadataId, profile?.id),
		{
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: t.Array(CatalogImageOptionSchema) },
			...cached({ maxAge: 300, private: true }),
			detail: { description: "Retrieve poster, backdrop and logo candidates from linked metadata providers." },
		},
	)
	.post(
		"/:metadataId/images/select",
		async ({ params, body, user, request }) => await metadataService.selectImage(params.metadataId, body, actorContext({ user, request })),
		{
			rateLimit: routeLimit("metadata-image-select", 30),
			adminOnly: true,
			params: MetadataIdParams,
			body: SelectCatalogImageSchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: SuccessResponseSchema },
			detail: { description: "Select and download a poster, backdrop or logo candidate." },
		},
	)
	.post(
		"/:metadataId/images/upload",
		async ({ params, body, user, request }) =>
			await metadataService.uploadImage(params.metadataId, body.type, body.file, actorContext({ user, request })),
		{
			rateLimit: routeLimit("metadata-image-upload", 20),
			adminOnly: true,
			params: MetadataIdParams,
			body: t.Object({
				type: CatalogImageTypeSchema,
				// The real limit is the live `images.maxUploadBytes` setting (enforced
				// in the service); this is only the protocol ceiling for the body.
				file: t.File({ type: "image/*", maxSize: MAX_REQUEST_BODY_BYTES }),
			}),
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: SuccessResponseSchema },
			detail: { description: "Upload, optimize and activate a custom poster, backdrop or logo." },
		},
	)
	.get(
		"/:metadataId/up-next",
		async ({ params, query, profile }) => ({
			data: await episodeQueueService.getUpNext(params.metadataId, requireProfileId(profile), query.limit ?? 5),
		}),
		{
			rateLimit: routeLimit("metadata-up-next", 30),
			params: MetadataIdParams,
			query: UpNextQuerySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 200: UpNextResponseSchema },
			detail: {
				description:
					"Next 3–5 episodes of a series in the profile's effective order, starting at the resumed or first unwatched episode; specials and Next Up rules apply.",
			},
		},
	)
	.get(
		"/:metadataId/episodes/:episodeId/neighbors",
		async ({ params, profile }) => await episodeQueueService.getNeighbors(params.metadataId, params.episodeId, requireProfileId(profile)),
		{
			rateLimit: routeLimit("metadata-episode-neighbors", 30),
			params: t.Composite([MetadataIdParams, EpisodeIdParams]),
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: EpisodeNeighborsResponseSchema },
			detail: {
				description:
					"Previous and next episode in the profile's effective order, across season boundaries and excluding specials per policy, with saved resume positions.",
			},
		},
	)
	.get(
		"/:metadataId/progress",
		async ({ params, profile }) => await episodeQueueService.getProgress(params.metadataId, requireProfileId(profile)),
		{
			rateLimit: routeLimit("metadata-series-progress", 30),
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: SeriesProgressResponseSchema },
			detail: {
				description:
					"Watched and total episode counts, percent and the next/last watched episode of a series for the active profile, in the effective order and excluding specials per policy.",
			},
		},
	)
	.get(
		"/:metadataId/details-view",
		async ({ params, query, profile, request, set, user }) =>
			withEtagResponse(
				request,
				set,
				() =>
					metadataService.getDetailsView(
						params.metadataId,
						profile?.id,
						toResourceActionContext(user, profile, serverCapabilitiesService.get()),
						query,
					),
				{
					// The details view runs ~17 queries; options enable the shared body
					// cache, so a repeat/304 request skips the whole aggregation (cleared
					// on metadata writes and per-profile progress writes).
					profileId: profile?.id,
				},
			),
		{
			params: MetadataIdParams,
			query: DetailsViewQuerySchema,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "metadata.details-view" },
			deduplicate: {},
			detail: {
				description:
					"Get full aggregated view of title metadata, seasons/episodes, media files, and active profile user state in one request. `fields` projects metadata and similar rows; `include` selects the sections to compute and return (all when omitted).",
			},
		},
	)
	.get(
		"/:metadataId/history",
		async ({ params, query, profile }) => await titleHistoryService.getHistory(params.metadataId, requireProfileId(profile), query),
		{
			params: MetadataIdParams,
			query: titleHistoryQuerySchema,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "metadata.history.response" },
			detail: {
				description:
					"Recent viewings of a title for the active profile, newest first, with its play count and first/last played dates. `from`/`to` are inclusive ISO bounds; `includeEpisodes=true` keeps episode numbers on the rows.",
			},
		},
	)
	.post(
		"/:metadataId/history",
		async ({ params, body, profile, user, request }) =>
			await titleHistoryService.addViewing(params.metadataId, body, requireProfileId(profile), actorContext({ user, request })),
		{
			rateLimit: routeLimit("metadata-history-add", 30),
			params: MetadataIdParams,
			body: "metadata.history.create.body",
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 200: "success.response" },
			detail: {
				description:
					"Record a completed viewing for the active profile, optionally with a past `watchedAt` and a media file or episode of this title. Repeating the same profile, title, day and media file is a no-op.",
			},
		},
	)
	.delete(
		"/:metadataId/history/:historyId",
		async ({ params, profile, user, request }) =>
			await titleHistoryService.removeViewing(
				params.metadataId,
				params.historyId,
				requireProfileId(profile),
				actorContext({ user, request }),
			),
		{
			rateLimit: routeLimit("metadata-history-delete", 30),
			params: t.Composite([MetadataIdParams, t.Object({ historyId: t.String({ minLength: 1, maxLength: 128 }) })]),
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "success.response" },
			detail: { description: "Remove one of the active profile's own viewing rows of this title." },
		},
	)
	.get("/:metadataId", async ({ params, query, profile }) => await metadataService.getById(params.metadataId, query, profile?.id), {
		params: MetadataIdParams,
		query: "fields.schema",
		response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "metadata.schema" },
		...cached({ maxAge: 120, private: true }),
		detail: {
			description: "Retrieve detailed information about a specific metadata entry by its ID.",
		},
	})
	.patch(
		"/:metadataId",
		async ({ params, body, query, user, request }) =>
			await metadataService.update(params.metadataId, body, query, actorContext({ user, request })),
		{
			rateLimit: routeLimit("metadata-update", 30),
			adminOnly: true,
			params: MetadataIdParams,
			body: "metadata.update.body",
			query: "fields.schema",
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "metadata.schema" },
			detail: {
				description: "Modify an existing metadata entry's details.",
			},
		},
	)
	.post(
		"/:metadataId/providers",
		async ({ params, body, query, user, request }) =>
			await metadataService.linkProvider(params.metadataId, body, query, actorContext({ user, request })),
		{
			rateLimit: routeLimit("metadata-provider-link", 10),
			adminOnly: true,
			params: MetadataIdParams,
			body: LinkMetadataProviderSchema,
			query: "fields.schema",
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "metadata.schema" },
			detail: {
				description: "Link an additional metadata provider and re-aggregate fields by priority.",
			},
		},
	)
	.post(
		"/:metadataId/rematch",
		async ({ params, body, query, user, request }) =>
			await metadataService.rematch(params.metadataId, body, query, actorContext({ user, request })),
		{
			rateLimit: routeLimit("metadata-rematch", 10),
			adminOnly: true,
			params: MetadataIdParams,
			body: RematchMetadataSchema,
			query: "fields.schema",
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "metadata.schema" },
			detail: {
				description: "Rematch metadata entry with a specific provider search result.",
			},
		},
	)
	.delete(
		"/:metadataId",
		async ({ params, user, request }) => await metadataService.delete(params.metadataId, actorContext({ user, request })),
		{
			rateLimit: routeLimit("metadata-delete", 10),
			adminOnly: true,
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "success.response" },
			detail: {
				description: "Permanently remove a metadata entry from the system.",
			},
		},
	)
	.post(
		"/:metadataId/merge",
		async ({ params, body, user, request }) =>
			await metadataService.mergeMetadata(params.metadataId, body.sourceMetadataId, actorContext({ user, request })),
		{
			rateLimit: routeLimit("metadata-merge", 10),
			adminOnly: true,
			params: MetadataIdParams,
			body: t.Object({
				sourceMetadataId: t.String(),
			}),
			response: {
				...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND,
				200: t.Object({
					success: t.Literal(true),
					targetId: t.String(),
				}),
			},
			detail: {
				description: "Merge another metadata entry into this one.",
			},
		},
	)
	.get(
		"/:metadataId/similar",
		async ({ params, query, profile }) => await metadataService.getSimilar(params.metadataId, query, profile?.id),
		{
			params: MetadataIdParams,
			query: t.Composite([PaginationSchema, FieldsSchema]),
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "metadata.paginated.schema" },
			...cached({ maxAge: 60, private: true }),
			detail: {
				description: "Retrieve a list of metadata entries similar to the specified one, based on various shared attributes.",
			},
		},
	)
	.post(
		"/bulk-delete",
		async ({ body, user, request }) => await metadataService.deleteMany(body.ids, { force: body.force }, actorContext({ user, request })),
		{
			adminOnly: true,
			rateLimit: routeLimit("metadata-bulk-delete", 10),
			body: BulkDeleteBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: BulkDeleteResultSchema },
			detail: {
				description: "Remove up to 50 titles in turn. A title is held back while a stream plays one of its files, unless force is set.",
			},
		},
	)
	.post("/bulk-refresh-images", async ({ body, request }) => await metadataService.refreshImagesMany(body.ids, request.signal), {
		adminOnly: true,
		rateLimit: routeLimit("metadata-bulk-refresh-images", 30),
		body: BulkRefreshBodySchema,
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: BulkRefreshResultSchema },
		detail: {
			description:
				"Force-refresh the posters, backdrops and logos of up to 50 titles in turn. Each id reports its own outcome, so one failure does not stop the others.",
		},
	})
	.post(
		"/:metadataId/refresh-images",
		async ({ params, body, request }) =>
			await metadataService.refreshImages(params.metadataId, { force: body?.force ?? true }, request.signal),
		{
			rateLimit: routeLimit("metadata-refresh-images", 10),
			adminOnly: true,
			params: MetadataIdParams,
			body: t.Optional(
				t.Object({
					force: t.Optional(t.Boolean()),
				}),
			),
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: SuccessResponseSchema },
			detail: {
				description: "Force download and refresh posters, backdrops, logos, and child images from linked provider.",
			},
		},
	);
