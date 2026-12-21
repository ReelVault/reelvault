import {
	type ApiKeyScope,
	BulkDeleteBodySchema,
	BulkResultSchema,
	CreateMetadataSchema,
	type DiscoverMetadata,
	DiscoverMetadataSchema,
	FacetResultsSchema,
	type IncludeQuery,
	IncludeQuerySchema,
	LinkMetadataProviderSchema,
	METADATA_INCLUDES,
	METADATA_LIST_INCLUDES,
	METADATA_SIMILAR_INCLUDES,
	MetadataByIdResponseSchema,
	MetadataFiltersSchema,
	MetadataGroupingSchema,
	MetadataImageOptionSchema,
	MetadataImageTypeSchema,
	MetadataImageTypesQuerySchema,
	MetadataListItemSchema,
	MetadataMergeBodySchema,
	MetadataMergePreviewSchema,
	MetadataMergeResultSchema,
	MetadataRefreshBodySchema,
	MetadataSortingSchema,
	MetadataSplitBodySchema,
	MetadataSplitPreviewSchema,
	MetadataSplitResultSchema,
	MetadataStateSchema,
	OperationQueuedResponseSchema,
	PageResponseSchema,
	RelationPageSchema,
	RematchMetadataSchema,
	SelectMetadataImageCandidateSchema,
	SuccessResponseSchema,
	UpdateMetadataSchema,
	type User,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { authMiddleware, isAdminFragmentCaller } from "@/api/middleware/auth/auth.middleware";
import { cached } from "@/api/middleware/cache/response-cache.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import {
	commonModel,
	cursorListQuerySchema,
	FieldsSchema,
	includeFieldSchema,
	PaginationSchema,
	projectedResponseSchema,
	ROUTE_ERRORS,
} from "@/api/schemas/common/common.schema";
import { MetadataIdParams } from "@/api/schemas/common/route-params.schema";
import { MediaFileWithTechnicalStreamsSchema } from "@/api/schemas/media/media-file-technical.schema";
import { actorContext } from "@/api/utils/audit-context.utils";
import { MAX_REQUEST_BODY_BYTES } from "@/config/server/server.constants";
import { mergeMetadataTitles, previewMetadataMerge } from "@/services/admin/metadata/metadata-merge.service";
import { previewMetadataSplit, splitMetadataTitle } from "@/services/admin/metadata/metadata-split.service";
import { metadataActionsFromCounts, toResourceActionContext, withActions } from "@/services/auth/permissions/resource-actions.service";
import { collectionsService } from "@/services/catalog/collections.service";
import { metadataService } from "@/services/catalog/metadata/metadata.service";
import {
	byIdFieldsMask,
	metadataConfigurationFragment,
	parseMetadataIncludes,
	pruneMetadataRow,
	withMetadataState,
} from "@/services/catalog/metadata/records/metadata-state.reader";
import { metadataRefreshQueueService } from "@/services/catalog/metadata/refresh/metadata-refresh-queue.service";
import { seasonsService } from "@/services/catalog/seasons.service";
import { mediaService as mediaFilesService } from "@/services/media/media-files/media-files.service";
import { serverCapabilitiesService } from "@/services/server/server-capabilities.service";
import { resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { DomainError } from "@/utils/errors/domain.errors";

const TITLE_INCLUDE_NAMES: ReadonlySet<string> = new Set(METADATA_INCLUDES);

/** The `include` values the list route accepts; every fragment is off by default. */
const METADATA_LIST_INCLUDE_NAMES: ReadonlySet<string> = new Set(METADATA_LIST_INCLUDES);

/** The `include` values the similar route accepts; every fragment is off by default. */
const METADATA_SIMILAR_INCLUDE_NAMES: ReadonlySet<string> = new Set(METADATA_SIMILAR_INCLUDES);

/**
 * `GET /:metadataId` query: `fields` plus `include` with at most as many names as
 * `METADATA_INCLUDES` declares. The names themselves are checked by the handler
 * against `METADATA_INCLUDES`, so an unknown one answers
 * `validation.invalid_include` instead of a schema error.
 */
const MetadataByIdQuerySchema = t.Composite([
	FieldsSchema,
	t.Object({
		include: includeFieldSchema(METADATA_INCLUDES.length),
	}),
]);

/** The by-id response: the SDK core-plus-includes shape, with media files in their owning route's technical form. */
const MetadataByIdRouteResponseSchema = t.Object({
	...MetadataByIdResponseSchema.properties,
	mediaFiles: t.Optional(RelationPageSchema(MediaFileWithTechnicalStreamsSchema)),
});

/**
 * List filters plus the bounded facet list. The names themselves are checked by the
 * service: SDK `NameListSchema` makes TypeBox throw a transform-decode error for an
 * invalid name, which the error middleware maps to a 400 validation error, so only
 * the shape lives here.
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
	...IncludeQuerySchema.properties,
	...MetadataImageTypesQuerySchema.properties,
});

/** Group counts travel with the page so the client never groups a full catalog list itself. */
const MetadataListSchema = PageResponseSchema(projectedResponseSchema(DiscoverMetadataSchema));

/** The list row: the SDK list item (core plus new-content fields, with its `state` fragment) wrapped as a page. */
const MetadataListResponseSchema = PageResponseSchema(projectedResponseSchema(MetadataListItemSchema));

/** Similar titles ride their full row; only the profile's `state` is added on request. */
const MetadataSimilarSchema = PageResponseSchema(
	projectedResponseSchema(t.Composite([DiscoverMetadataSchema, t.Object({ state: t.Optional(MetadataStateSchema) })])),
);

async function listMetadata(
	query: Parameters<typeof metadataService.getAll>[0] & IncludeQuery,
	user: Pick<User, "role"> | null | undefined,
	profile: { id: string } | null | undefined,
	apiKeyScope?: ApiKeyScope,
) {
	const includes = parseMetadataIncludes(query.include, METADATA_LIST_INCLUDE_NAMES);
	const profileId = profile?.id;
	const page = await metadataService.getAll(query, profileId, includes);
	const prunedPage = { ...page, data: page.data.map((row) => pruneMetadataRow(row, includes)) };

	let result = prunedPage;
	if (includes.has("state") && profileId !== undefined) {
		result = await withMetadataState(prunedPage, profileId);
	}
	if (!includes.has("actions")) return result;

	const policy = await resolveProfilePolicy(profile?.id);
	const actionContext = toResourceActionContext(user, profile, serverCapabilitiesService.get(), policy, apiKeyScope);
	const countsByMetadataId = await mediaFilesService.getMediaFileActionCountsByMetadataIds(result.data.map((row) => row.id));
	const data = result.data.map((row) =>
		withActions(
			row,
			metadataActionsFromCounts({ ...actionContext, mediaFileCounts: countsByMetadataId.get(row.id) ?? { fileCount: 0, enabledCount: 0 } }),
		),
	);

	return { ...result, data };
}

export const metadataRoutes = new Elysia({
	prefix: "/metadata",
	tags: ["Metadata"],
})
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.model({
		// Unsafe: Elysia's schema resolution collapses the SDK's map-built provider entity-type union to never.
		"metadata.schema": t.Unsafe<DiscoverMetadata>(projectedResponseSchema(DiscoverMetadataSchema)),
		"metadata.by-id.schema": t.Unsafe<(typeof MetadataByIdRouteResponseSchema)["static"]>(
			projectedResponseSchema(MetadataByIdRouteResponseSchema),
		),
		"metadata.paginated.schema": MetadataListSchema,
		"metadata.list.schema": MetadataListResponseSchema,
		"metadata.similar.schema": MetadataSimilarSchema,
		"metadata.create.body": CreateMetadataSchema,
		"metadata.update.body": UpdateMetadataSchema,
	})
	.guard({ auth: true, profileUnlessOpenAccount: true })
	.get("/", async ({ query, user, profile, apiKey }) => await listMetadata(query, user, profile, apiKey?.scope), {
		query: MetadataListQuerySchema,
		response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 200: "metadata.list.schema" },
		...cached({ maxAge: 60, private: true }),
		detail: {
			operationId: "listMetadata",
			summary: "List titles",
			description:
				"Retrieve a paginated list of metadata entries for movies and TV shows. Each row is the core title by default; `include` adds only its own fragment: `state` (the active profile's default-list flag and watch status), `actions` (the actions the caller may run), `images` or `genres`. An unknown include value answers 400 `validation.invalid_include`. `q` is the existing FTS5 prefix/title search; `groupBy=decade|genre` returns whole-result group counts in `groups` and orders the page by group, and `foldersFirst=true` orders by library path before the requested sort.",
		},
	})
	.get("/facets", async ({ query, profile }) => await metadataService.getFacets(query, profile?.id), {
		rateLimit: routeLimit("metadata-facets", 30),
		query: MetadataFacetsQuerySchema,
		response: { ...ROUTE_ERRORS.VALIDATED, 200: FacetResultsSchema },
		...cached({ maxAge: 60, private: true }),
		detail: {
			operationId: "listMetadataFacets",
			summary: "Count titles per facet value for the supplied filters",
			description:
				"Count titles per facet value for the supplied filters. Each facet ignores its own filter; watched and rating counts use the active profile.",
		},
	})
	.post(
		"/",
		async ({ body, query, user, request, set }) => {
			set.status = 201;

			return await metadataService.create(body, query, actorContext({ user, request }));
		},
		{
			rateLimit: routeLimit("metadata-create", 10),
			adminOnly: true,
			body: "metadata.create.body",
			query: "fields.schema",
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 201: "metadata.schema" },
			detail: {
				operationId: "createMetadata",
				summary: "Add a new metadata entry to the system",
				description: "Add a new metadata entry to the system.",
			},
		},
	)
	.get(
		"/:metadataId/image-candidates",
		async ({ params, profile }) => await metadataService.getImageOptions(params.metadataId, profile?.id),
		{
			params: MetadataIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 200: t.Array(MetadataImageOptionSchema) },
			...cached({ maxAge: 300, private: true }),
			detail: {
				operationId: "getMetadataImageCandidates",
				summary: "Retrieve poster, backdrop and logo candidates from linked metadata providers",
				description: "Retrieve poster, backdrop and logo candidates from linked metadata providers.",
			},
		},
	)
	.put(
		"/:metadataId/images/:kind",
		async ({ params, body, user, request }) => {
			if ("file" in body)
				return await metadataService.uploadImage(params.metadataId, params.kind, body.file, actorContext({ user, request }));

			return await metadataService.selectImage(params.metadataId, { ...body, type: params.kind }, actorContext({ user, request }));
		},
		{
			rateLimit: routeLimit("metadata-image-write", 20),
			adminOnly: true,
			params: t.Object({ ...MetadataIdParams.properties, kind: MetadataImageTypeSchema }),
			body: t.Union([SelectMetadataImageCandidateSchema, t.Object({ file: t.File({ type: "image/*", maxSize: MAX_REQUEST_BODY_BYTES }) })]),
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: SuccessResponseSchema },
			detail: {
				operationId: "putMetadataImage",
				summary: "Set one artwork kind from a candidate or upload",
				description:
					"Set one artwork kind: a JSON body with `providerId` and `url` selects a candidate, a multipart `file` uploads, optimizes and activates a custom image.",
			},
		},
	)
	.get(
		"/:metadataId",
		async ({ params, query, profile, user, profileLocked, apiKey }) => {
			const includes = parseMetadataIncludes(query.include, TITLE_INCLUDE_NAMES);
			const profileId: string | undefined = profile?.id;
			const isAdmin = await isAdminFragmentCaller(user, profile, profileLocked, apiKey);
			// Only the opt-in similar read shares this title verdict with the detail read.
			const titleVerdicts = includes.has("similar") ? new Map<string, boolean>() : undefined;
			const row = await metadataService.getById(
				params.metadataId,
				{ fields: byIdFieldsMask(query.fields, includes) },
				profileId,
				titleVerdicts,
			);

			// The row carries only the core (or the caller's projection) plus the
			// requested attribute groups; the internal loads are read off it and
			// every non-response relation key is dropped before assembly.
			const firstCollectionId = includes.has("collection") ? row.collections[0]?.id : undefined;
			const externalIds = includes.has("externalIds") ? row.providers : undefined;
			const base = pruneMetadataRow(row, includes);
			const configuration = includes.has("configuration") && isAdmin ? metadataConfigurationFragment(row) : undefined;

			const loadCollection = async () => {
				if (firstCollectionId === undefined) return;
				return await collectionsService.getById(firstCollectionId);
			};
			const loadSeasons = async () => {
				if (!includes.has("seasons")) return;
				return await seasonsService.getFirstPageByMetadataId(params.metadataId, 20);
			};
			const loadMediaFiles = async () => {
				if (!includes.has("mediaFiles")) return;
				return await mediaFilesService.getFirstPageByMetadataId(params.metadataId, 20, profileId);
			};
			const loadSimilar = async () => {
				if (!includes.has("similar")) return;
				return await metadataService.getSimilar(params.metadataId, { page: 1, limit: 20 }, profileId, titleVerdicts);
			};
			const [collection, seasonsPage, mediaFilesPage, similarPage] = await Promise.all([
				loadCollection(),
				loadSeasons(),
				loadMediaFiles(),
				loadSimilar(),
			]);

			type SeasonRow = NonNullable<typeof seasonsPage>["data"][number];
			let seasons:
				| { data: Array<Omit<SeasonRow, "createdAt" | "updatedAt"> & { createdAt: string; updatedAt: string }>; hasMore: boolean }
				| undefined;
			if (seasonsPage !== undefined) {
				seasons = {
					data: seasonsPage.data.map((season) => ({
						...season,
						createdAt: season.createdAt.toISOString(),
						updatedAt: season.updatedAt.toISOString(),
					})),
					hasMore: seasonsPage.hasMore,
				};
			}

			let result = {
				...base,
				...(configuration === undefined ? {} : { configuration }),
				...(includes.has("collection") ? { collection: collection ?? null } : {}),
				...(externalIds === undefined ? {} : { externalIds }),
				...(seasons === undefined ? {} : { seasons }),
				...(mediaFilesPage === undefined ? {} : { mediaFiles: { data: mediaFilesPage.data, hasMore: mediaFilesPage.hasMore } }),
				...(similarPage === undefined ? {} : { similar: { data: similarPage.data, hasMore: similarPage.hasMore } }),
			};

			if (includes.has("state") && profileId !== undefined) {
				const page = await withMetadataState({ data: [result] }, profileId);
				result = page.data[0] ?? result;
			}
			if (!includes.has("actions")) return result;
			const policy = await resolveProfilePolicy(profileId);
			const actionContext = toResourceActionContext(user, profile, serverCapabilitiesService.get(), policy, apiKey?.scope);
			const mediaFileCounts = await mediaFilesService.getMediaFileActionCounts(params.metadataId);
			return withActions(result, metadataActionsFromCounts({ ...actionContext, mediaFileCounts }));
		},
		{
			params: MetadataIdParams,
			query: MetadataByIdQuerySchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 200: "metadata.by-id.schema" },
			...cached({ maxAge: 120, private: true }),
			detail: {
				operationId: "getMetadata",
				summary: "Retrieve a specific metadata entry by its ID",
				description:
					"Retrieve a specific metadata entry by its ID. The response is the core row by default; `fields` projects the core, and each relation arrives only through its `include` value: `state` (the active profile's default-list flag, watch status and progress percent), `actions` (the actions the caller may run), `images`, `genres`, `companies`, `keywords`, `cast`, `collection`, `seasons`, `mediaFiles`, `similar`, `externalIds` or, for administrators, its provider identity, matching bookkeeping and money figures (`configuration`). An unknown include value answers 400 `validation.invalid_include`.",
			},
		},
	)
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
				operationId: "updateMetadata",
				summary: "Modify an existing metadata entry's details",
				description: "Modify an existing metadata entry's details.",
			},
		},
	)
	.post(
		"/:metadataId/provider-links",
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
				operationId: "createMetadataProviderLink",
				summary: "Link an additional metadata provider and re-aggregate fields by priority",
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
				operationId: "rematchMetadata",
				summary: "Rematch metadata entry with a specific provider search result",
				description: "Rematch metadata entry with a specific provider search result.",
			},
		},
	)
	.post(
		"/:metadataId/refresh",
		async ({ params, body, user, request, status }) => {
			const task = await metadataRefreshQueueService.queue(
				{ metadataId: params.metadataId, scope: body.scope },
				actorContext({ user, request }),
			);
			if (!task)
				throw new DomainError("internal", "Metadata refresh operation was not created", { code: "admin.metadata.refresh_not_created" });

			return status(202, {
				success: true,
				operationId: task.operationId,
				status: "pending",
			});
		},
		{
			rateLimit: routeLimit("metadata-refresh", 10),
			adminOnly: true,
			params: MetadataIdParams,
			body: MetadataRefreshBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 202: OperationQueuedResponseSchema },
			detail: {
				operationId: "refreshMetadata",
				summary: "Queue a refresh of one title",
				description:
					"Queue a refresh of one title: `scope: all` refreshes the title and its artwork, `scope: images` refreshes only the artwork. Both answer 202 with the queued operation.",
			},
		},
	)
	.delete(
		"/:metadataId",
		async ({ params, user, request, set }) => {
			await metadataService.delete(params.metadataId, actorContext({ user, request }));
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("metadata-delete", 10),
			adminOnly: true,
			params: MetadataIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "deleteMetadata",
				summary: "Permanently remove a metadata entry from the system",
				description: "Permanently remove a metadata entry from the system.",
			},
		},
	)
	.post(
		"/:metadataId/merge",
		async ({ params, body, user, request }) => {
			if (body.dryRun === true) return await previewMetadataMerge({ targetId: params.metadataId, sourceIds: body.sourceIds });

			return await mergeMetadataTitles({ targetId: params.metadataId, sourceIds: body.sourceIds }, actorContext({ user, request }));
		},
		{
			rateLimit: routeLimit("metadata-merge", 10),
			adminOnly: true,
			params: MetadataIdParams,
			body: MetadataMergeBodySchema,
			response: {
				...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND,
				409: "error.response",
				200: t.Union([MetadataMergePreviewSchema, MetadataMergeResultSchema]),
			},
			detail: {
				operationId: "mergeMetadata",
				summary: "Preview or run a title merge",
				description:
					"With `dryRun: true`, report the files, episodes, provider ids, collections, ratings, playlist items, progress and history that would move and write nothing. Otherwise merge duplicate titles into this one in one transaction. Media files and their progress/history follow the target; duplicate episodes with conflicting numbering are refused. Provider ids, collections, ratings, playlist items and user ratings keep the target's value on collision. Empty sources are deleted and the counts are audited.",
			},
		},
	)
	.post(
		"/:metadataId/split",
		async ({ params, body, user, request }) => {
			const { dryRun, ...options } = body;
			if (dryRun === true) return await previewMetadataSplit({ metadataId: params.metadataId, ...options });

			return await splitMetadataTitle({ metadataId: params.metadataId, ...options }, actorContext({ user, request }));
		},
		{
			rateLimit: routeLimit("metadata-split", 10),
			adminOnly: true,
			params: MetadataIdParams,
			body: MetadataSplitBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: t.Union([MetadataSplitPreviewSchema, MetadataSplitResultSchema]) },
			detail: {
				operationId: "splitMetadata",
				summary: "Preview or run a title split",
				description:
					"With `dryRun: true`, report the new titles and what would move without writing. Otherwise split a title into one metadata record per library or folder group. The largest group stays on the original. New records carry only title, type and year plus a provider link when an id can be derived safely from the folder path; media files, seasons and dependent rows follow their group. The operation is audited with counts.",
			},
		},
	)
	.get(
		"/:metadataId/similar",
		async ({ params, query, profile }) => {
			const includes = parseMetadataIncludes(query.include, METADATA_SIMILAR_INCLUDE_NAMES);
			const page = await metadataService.getSimilar(params.metadataId, query, profile?.id);
			if (!includes.has("state") || profile?.id === undefined) return page;

			return await withMetadataState(page, profile.id);
		},
		{
			params: MetadataIdParams,
			query: t.Composite([PaginationSchema, FieldsSchema, MetadataImageTypesQuerySchema, IncludeQuerySchema]),
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 200: "metadata.similar.schema" },
			...cached({ maxAge: 60, private: true }),
			detail: {
				operationId: "getMetadataSimilar",
				summary: "Retrieve a list of metadata entries similar to the specified one, based on various shared attributes",
				description:
					"Retrieve a list of metadata entries similar to the specified one, based on various shared attributes. `include=state` adds the active profile's `state` to each row.",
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
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: BulkResultSchema },
			detail: {
				operationId: "bulkDeleteMetadata",
				summary: "Remove up to 50 titles in turn",
				description: "Remove up to 50 titles in turn. A title is held back while a stream plays one of its files, unless force is set.",
			},
		},
	);
