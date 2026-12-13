import {
	BulkDeleteBodySchema,
	BulkDeleteResultSchema,
	BulkRefreshBodySchema,
	BulkRefreshResultSchema,
	CreateMediaFileSchema,
	MarkerImportResultSchema,
	MediaChapterSchema,
	MediaFileFiltersSchema,
	MediaFileScanResultSchema,
	MediaFileSortingSchema,
	MediaMarkerFiltersSchema,
	MediaMarkerSchema,
	type MetadataState,
	OperationQueuedResponseSchema,
	PaginatedResponseSchema,
	PlaybackArtifactSchema,
	ReassignMediaFileSchema,
	SetMediaMarkersSchema,
	UpdateMediaFileSchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";
import { LIBRARY_REFRESH_WINDOW_MS } from "@/api/api.constants";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { cached } from "@/api/middleware/cache/response-cache.middleware";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import {
	BinaryResponseSchema,
	ClampedNumeric,
	commonModel,
	FieldsSchema,
	listQuerySchema,
	ROUTE_ERRORS,
} from "@/api/schemas/common/common.schema";
import { MediaFileArtifactParams, MediaFileIdParams } from "@/api/schemas/common/route-params.schema";
import {
	MediaFileByIdWithTechnicalStreamsSchema,
	MediaFileListItemWithTechnicalStreamsSchema,
	MediaFileWithTechnicalStreamsSchema,
} from "@/api/schemas/media/media-file-technical.schema";
import { assertRouteMediaAccess } from "@/api/utils/access-context.utils";
import { actorContext } from "@/api/utils/audit-context.utils";
import { attachmentResponse } from "@/api/utils/binary-response.utils";
import {
	mediaFileActions,
	type ResourceActionContext,
	toResourceActionContext,
} from "@/services/auth/permissions/resource-actions.service";
import { parseMetadataIncludes, withMetadataState } from "@/services/catalog/metadata/records/metadata-state.reader";
import { mediaService } from "@/services/media/media-files/media-files.service";
import { serverCapabilitiesService } from "@/services/server/server-capabilities.service";
import { assertMediaFileVisibleToProfile } from "@/services/users/ratings/content-rating.service";
import { isRecord } from "@/utils/types/type.utils";

const MEDIA_FILE_INCLUDES = ["state", "actions", "streams", "artifacts", "chapters"] as const;
const MEDIA_FILE_INCLUDE_NAMES: ReadonlySet<string> = new Set(MEDIA_FILE_INCLUDES);

/** The relation keys the by-id read loads that ride only under `include=streams` (plus the stream counts a projection may add). */
const STREAM_KEYS = ["videoStreams", "audioStreams", "subtitles", "audioStreamCount", "subtitleCount"] as const;

const INCLUDE_NAME_PATTERN = "[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}";

/**
 * The shared `include` query: at most five names. The names themselves are
 * checked by the handler against `MEDIA_FILE_INCLUDES`, so an unknown one
 * answers `validation.invalid_include` instead of a schema error.
 */
const MediaFileIncludeQuerySchema = t.Object({
	include: t.Optional(
		t.Union([
			t.String({
				minLength: 1,
				maxLength: MEDIA_FILE_INCLUDES.length * 64 + (MEDIA_FILE_INCLUDES.length - 1),
				pattern: `^${INCLUDE_NAME_PATTERN}(,${INCLUDE_NAME_PATTERN}){0,${MEDIA_FILE_INCLUDES.length - 1}}$`,
			}),
			t.Array(t.String({ minLength: 1, maxLength: 64, pattern: `^${INCLUDE_NAME_PATTERN}$` }), { maxItems: MEDIA_FILE_INCLUDES.length }),
		]),
	),
});

/** `GET /:mediaFileId` query: `fields` plus the shared `include`. */
const MediaFileByIdQuerySchema = t.Composite([FieldsSchema, MediaFileIncludeQuerySchema]);

/** `GET /` query: pagination, `fields`, filters and sorting, plus the shared `include`. */
const MediaFileListQuerySchema = t.Composite([
	listQuerySchema({ filters: MediaFileFiltersSchema, sorting: MediaFileSortingSchema }),
	MediaFileIncludeQuerySchema,
]);

function stringField(entity: unknown, key: string): string | undefined {
	if (!isRecord(entity)) return undefined;

	const value = entity[key];

	return typeof value === "string" ? value : undefined;
}

/**
 * The active profile's state of the file's title — the same `state` a title
 * carries — read from the file's `metadataId`. Without a profile (or a
 * projection that dropped `metadataId`) no state can be reported.
 */
async function mediaFileState(entity: unknown, profileId: string | undefined): Promise<MetadataState | undefined> {
	if (profileId === undefined) return undefined;

	const metadataId = stringField(entity, "metadataId");
	if (metadataId === undefined) return undefined;

	const page = await withMetadataState({ data: [{ id: metadataId }] }, profileId);

	return page.data[0]?.state;
}

/** The fragments the by-id read does not already carry: artifacts, chapters and state, each only when asked for. */
async function mediaFileFragments(
	mediaFileId: string,
	entity: unknown,
	included: ReadonlySet<string>,
	profileId: string | undefined,
): Promise<Record<string, unknown>> {
	const fragment: Record<string, unknown> = {};

	if (included.has("artifacts")) fragment.artifacts = await mediaService.listArtifacts(mediaFileId);
	if (included.has("chapters")) fragment.chapters = await mediaService.listChapters(mediaFileId);
	if (included.has("state")) {
		const state = await mediaFileState(entity, profileId);

		if (state !== undefined) fragment.state = state;
	}

	return fragment;
}

/**
 * One list row answers the core file row, restoring each fragment only on
 * request — the shape the by-id route answers for one file. The projected
 * stream counts stay: `fields` asks for them by name.
 */
async function mediaFileListRow(
	entity: unknown,
	included: ReadonlySet<string>,
	profileId: string | undefined,
	actionContext: ResourceActionContext | undefined,
): Promise<Record<string, unknown>> {
	if (!isRecord(entity)) return {};

	const result: Record<string, unknown> = { ...entity };

	// Neither is a list fragment: the library row, and the storage-only height column outside the core.
	Reflect.deleteProperty(result, "library");
	Reflect.deleteProperty(result, "defaultVideoHeight");
	if (!included.has("streams")) {
		for (const key of ["videoStreams", "audioStreams", "subtitles"]) Reflect.deleteProperty(result, key);
	}
	if (!included.has("actions")) Reflect.deleteProperty(result, "actions");

	const mediaFileId = stringField(entity, "id");

	let fragments: Record<string, unknown> = {};
	if (mediaFileId !== undefined) {
		fragments = await mediaFileFragments(mediaFileId, entity, included, profileId);
	}

	let actions: ReturnType<typeof mediaFileActions> | undefined;
	if (actionContext !== undefined) {
		actions = mediaFileActions({ ...actionContext, mediaFile: { isEnabled: entity.isEnabled === false ? false : undefined } });
	}

	return { ...result, ...(actions === undefined ? {} : { actions }), ...fragments };
}

export const mediaFilesRoutes = new Elysia({
	prefix: "/media-files",
	tags: ["Media Files"],
})
	.use(commonModel)
	.use(authMiddleware)
	.model({
		// Keep requested relation fields (e.g. audioStreams, colorRange) in the serialized response.
		"media-file.schema": MediaFileWithTechnicalStreamsSchema,
		"media-file.by-id.schema": MediaFileByIdWithTechnicalStreamsSchema,
		"media-files.paginated.schema": PaginatedResponseSchema(MediaFileWithTechnicalStreamsSchema),
		"media-files.list.schema": PaginatedResponseSchema(MediaFileListItemWithTechnicalStreamsSchema),
		"media-files.create.body": CreateMediaFileSchema,
		"media-files.update.body": UpdateMediaFileSchema,
		"media-files.reassign.body": ReassignMediaFileSchema,
	})
	.guard({ auth: true, profileUnlessOpenAccount: true })
	.get(
		"/",
		async ({ query, profile, user }) => {
			const included = parseMetadataIncludes(query.include, MEDIA_FILE_INCLUDE_NAMES);
			const page = await mediaService.getAll(query, profile?.id);
			const actionContext = included.has("actions") ? toResourceActionContext(user, profile, serverCapabilitiesService.get()) : undefined;

			// awaits: sequential — each row is pruned from the loaded page
			const data = await Promise.all(page.data.map((entity) => mediaFileListRow(entity, included, profile?.id, actionContext)));

			return { ...page, data };
		},
		{
			query: MediaFileListQuerySchema,
			response: { ...ROUTE_ERRORS.AUTH, 200: "media-files.list.schema" },
			// Bursty browse traffic repeats the same page seconds apart; the key already
			// carries the session and profile, and catalog/media writes flush it.
			...cached({ maxAge: 10, private: true }),
			detail: {
				description:
					"Retrieve a paginated list of media files with extensive filtering by library, metadata, and technical properties. Each row is the media file row by default; `fields` projects the row, and `include` adds its video, audio and subtitle tracks (`streams`), its generated artifacts (`artifacts`), its container chapters (`chapters`), the active profile's title state (`state`) or the actions the caller may run (`actions`). An unknown include value answers 400 `validation.invalid_include`.",
			},
		},
	)
	.post("/refresh", async ({ status, user, request }) => status(202, await mediaService.refreshAll(actorContext({ user, request }))), {
		adminOnly: true,
		rateLimit: routeLimit("media-files-refresh-all", 1, LIBRARY_REFRESH_WINDOW_MS),
		response: { ...ROUTE_ERRORS.ADMIN, 202: OperationQueuedResponseSchema },
		detail: {
			description: "Queue a refresh of technical data and linked metadata for all media files.",
		},
	})
	.post(
		"/bulk-delete",
		async ({ body, user, request }) => await mediaService.deleteMany(body.ids, { force: body.force }, actorContext({ user, request })),
		{
			adminOnly: true,
			rateLimit: routeLimit("media-files-bulk-delete", 10),
			body: BulkDeleteBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: BulkDeleteResultSchema },
			detail: {
				description:
					"Remove up to 50 media file records in turn. A delete is held back while a stream plays one of the files, unless force is set.",
			},
		},
	)
	.post(
		"/bulk-refresh",
		async ({ body, status, user, request }) => status(202, await mediaService.refreshMany(body.ids, actorContext({ user, request }))),
		{
			adminOnly: true,
			rateLimit: routeLimit("media-files-bulk-refresh", 30),
			body: BulkRefreshBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 202: BulkRefreshResultSchema },
			detail: {
				description: "Queue a technical refresh for up to 50 media files in one request. Each id reports whether it was queued.",
			},
		},
	)
	.get(
		"/markers/export",
		async ({ query }) => {
			const text = await mediaService.exportMarkers(query);

			return attachmentResponse(text, { filename: "media-markers.ndjson", contentType: "application/x-ndjson; charset=utf-8" });
		},
		{
			adminOnly: true,
			query: MediaMarkerFiltersSchema,
			// Attachment download: the handler returns a Response, not JSON.
			response: { ...ROUTE_ERRORS.ADMIN, ...BinaryResponseSchema },
			detail: {
				description:
					"Download every timeline marker matching the filters as NDJSON, one marker per line, for backup or for moving them to another server.",
			},
		},
	)
	.post(
		"/markers/import",
		async ({ body, user, request }) => {
			return await mediaService.importMarkers(body, actorContext({ user, request }));
		},
		{
			rateLimit: routeLimit("media-file-markers-import", 10),
			adminOnly: true,
			// Sent as text/plain; a larger file than this is refused by the schema.
			body: t.String({ maxLength: 10_000_000 }),
			response: { ...ROUTE_ERRORS.ADMIN, 200: MarkerImportResultSchema },
			detail: {
				description:
					"Replace the timeline markers of every media file named in an NDJSON body (text/plain). The whole file is checked before anything is written.",
			},
		},
	)
	.get(
		"/markers",
		async ({ query }) => {
			return await mediaService.listAllMarkers(query);
		},
		{
			adminOnly: true,
			query: t.Composite([
				t.Object({ page: t.Optional(t.Integer({ minimum: 1 })), limit: t.Optional(ClampedNumeric(1, 1000)) }),
				MediaMarkerFiltersSchema,
			]),
			response: { ...ROUTE_ERRORS.ADMIN, 200: PaginatedResponseSchema(MediaMarkerSchema) },
			detail: {
				description:
					"List timeline markers across all media files (admin). `type`, `source` and `q` filter and `limit` sets the page size and `page` picks the page; the filters run in the database query.",
			},
		},
	)
	.get(
		"/:mediaFileId/artifacts",
		async ({ params, user, profile }) => {
			await assertRouteMediaAccess({ user, profile }, params.mediaFileId);

			return await mediaService.listArtifacts(params.mediaFileId);
		},
		{
			params: MediaFileIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: t.Array(PlaybackArtifactSchema) },
			detail: {
				description: "List artifacts generated for a media file by core or plugins.",
			},
		},
	)
	.get(
		"/:mediaFileId/artifacts/:artifactId",
		async ({ params, set, user, profile }) => {
			// awaits: sequential — access is checked before the artifact is read
			await assertRouteMediaAccess({ user, profile }, params.mediaFileId);
			const { artifact, file } = await mediaService.getArtifact(params.mediaFileId, params.artifactId);

			set.headers["Content-Type"] = artifact.contentType;
			// Access-checked content: a shared cache must never replay it to another
			// viewer after a policy change, so keep it browser-private.
			set.headers["Cache-Control"] = "private, max-age=86400, immutable";

			return file;
		},
		{
			params: MediaFileArtifactParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, ...BinaryResponseSchema },
			detail: {
				description: "Read an artifact through the server without exposing its storage path.",
			},
		},
	)
	.get(
		"/:mediaFileId/chapters",
		async ({ params, user, profile }) => {
			await assertRouteMediaAccess({ user, profile }, params.mediaFileId);

			return await mediaService.listChapters(params.mediaFileId);
		},
		{
			params: MediaFileIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: t.Array(MediaChapterSchema, { maxItems: 500 }) },
			detail: {
				description: "List the container chapters of a media file in playback order, separate from intro/credits markers.",
			},
		},
	)
	.get(
		"/:mediaFileId/markers",
		async ({ params, user, profile }) => {
			await assertRouteMediaAccess({ user, profile }, params.mediaFileId);

			return await mediaService.listMarkers(params.mediaFileId);
		},
		{
			params: MediaFileIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: t.Array(MediaMarkerSchema) },
			detail: {
				description: "List timeline markers (intro, credits, chapters, recap) for a media file.",
			},
		},
	)
	.post(
		"/:mediaFileId/markers",
		async ({ params, body, user, request }) => {
			return await mediaService.setMarkers(params.mediaFileId, body.markers, actorContext({ user, request }));
		},
		{
			rateLimit: routeLimit("media-file-markers-set", 60),
			adminOnly: true,
			params: MediaFileIdParams,
			body: SetMediaMarkersSchema,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: t.Array(MediaMarkerSchema) },
			detail: {
				description: "Set or replace timeline markers for a media file.",
			},
		},
	)
	.delete(
		"/:mediaFileId/markers",
		async ({ params, user, request, set }) => {
			await mediaService.deleteMarkers(params.mediaFileId, actorContext({ user, request }));
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("media-file-markers-clear", 30),
			adminOnly: true,
			params: MediaFileIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
			detail: {
				description: "Delete all timeline markers for a media file.",
			},
		},
	)
	.get(
		"/:mediaFileId",
		async ({ params, query, user, profile }) => {
			const included = parseMetadataIncludes(query.include, MEDIA_FILE_INCLUDE_NAMES);

			// awaits: sequential — visibility is checked before the file and its fragments are read
			await assertMediaFileVisibleToProfile(profile?.id, params.mediaFileId);
			const entity = await mediaService.getById(
				params.mediaFileId,
				query,
				toResourceActionContext(user, profile, serverCapabilitiesService.get()),
			);

			if (!isRecord(entity)) return entity;

			// The service read keeps its full relation shape for every other caller; this
			// route alone answers the core row, restoring each fragment only on request.
			const result: Record<string, unknown> = { ...entity };

			Reflect.deleteProperty(result, "library");
			if (!included.has("streams")) {
				for (const key of STREAM_KEYS) Reflect.deleteProperty(result, key);
			}
			if (!included.has("actions")) Reflect.deleteProperty(result, "actions");

			const fragments = await mediaFileFragments(params.mediaFileId, entity, included, profile?.id);

			return { ...result, ...fragments };
		},
		{
			params: MediaFileIdParams,
			query: MediaFileByIdQuerySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 200: "media-file.by-id.schema" },
			detail: {
				description:
					"Retrieve technical details about a specific media file by its ID. The response is the media file row by default; `fields` projects the row, and `include` adds its video, audio and subtitle tracks (`streams`), its generated artifacts (`artifacts`), its container chapters (`chapters`), the active profile's title state (`state`) or the actions the caller may run (`actions`). An unknown include value answers 400 `validation.invalid_include`.",
			},
		},
	)
	.post(
		"/:mediaFileId/refresh",
		async ({ params, status, user, request }) =>
			status(202, await mediaService.refresh(params.mediaFileId, actorContext({ user, request }))),
		{
			rateLimit: routeLimit("media-file-refresh", 10),
			adminOnly: true,
			params: MediaFileIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 202: OperationQueuedResponseSchema },
			detail: {
				description: "Refresh technical stream data with ffprobe and metadata from the linked provider.",
			},
		},
	)
	.post(
		"/:mediaFileId/verify",
		async ({ params, body, request }) => {
			return await mediaService.scan(params.mediaFileId, body, request.signal);
		},
		{
			adminOnly: true,
			rateLimit: routeLimit("media-file-scan", 10),
			params: MediaFileIdParams,
			body: t.Optional(
				t.Object({
					durationSeconds: t.Optional(t.Nullable(t.Integer({ minimum: 1, maximum: 3_600 }))),
				}),
			),
			response: {
				200: MediaFileScanResultSchema,
				...ROUTE_ERRORS.ADMIN_NOT_FOUND,
			},
			detail: {
				description: "Verify media file existence, readability, ffprobe compatibility, and run a quick decode integrity check.",
			},
		},
	)
	.delete(
		"/:mediaFileId",
		async ({ params, user, request, set }) => {
			await mediaService.delete(params.mediaFileId, actorContext({ user, request }));
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("media-file-delete", 10),
			adminOnly: true,
			params: MediaFileIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
			detail: {
				description: "Remove a media file record from the database. This does not delete the physical file.",
			},
		},
	)
	.patch(
		"/:mediaFileId",
		async ({ params, body, query, user, request }) =>
			await mediaService.update(params.mediaFileId, body, query, actorContext({ user, request })),
		{
			rateLimit: routeLimit("media-file-update", 30),
			adminOnly: true,
			params: MediaFileIdParams,
			body: "media-files.update.body",
			query: "fields.schema",
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "media-file.schema" },
			detail: {
				description: "Modify an existing media file record's metadata or associations.",
			},
		},
	)
	.post(
		"/:mediaFileId/reassign",
		async ({ params, body, query, user, request }) =>
			await mediaService.reassign(params.mediaFileId, body, query, actorContext({ user, request })),
		{
			rateLimit: routeLimit("media-file-reassign", 10),
			adminOnly: true,
			params: MediaFileIdParams,
			body: "media-files.reassign.body",
			query: "fields.schema",
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "media-file.schema" },
			detail: {
				description: "Reassign a media file to different metadata (either existing in library or newly imported from a provider).",
			},
		},
	);
