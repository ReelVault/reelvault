import {
	BulkDeleteBodySchema,
	BulkDeleteResultSchema,
	BulkRefreshBodySchema,
	BulkRefreshResultSchema,
	CreateMediaFileSchema,
	MarkerImportResultSchema,
	MediaFileAuditStatusSchema,
	MediaFileFiltersSchema,
	MediaFileSortingSchema,
	MediaMarkerFiltersSchema,
	MediaMarkerSchema,
	OperationQueuedResponseSchema,
	PlaybackArtifactSchema,
	ReassignMediaFileSchema,
	SetMediaMarkersSchema,
	UpdateMediaFileSchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";
import { LIBRARY_REFRESH_WINDOW_MS } from "@/api/api.constants";
import { authMiddleware } from "@/api/middleware/auth.middleware";
import { routeLimit } from "@/api/middleware/rate-limit.middleware";
import { cached } from "@/api/middleware/response-cache.middleware";
import {
	BinaryResponseSchema,
	ClampedNumeric,
	commonModel,
	listQuerySchema,
	PaginatedResponseSchema,
	ROUTE_ERRORS,
} from "@/api/schemas/common.schema";
import { MediaChapterSchema } from "@/api/schemas/media-chapters.schema";
import { MediaFileWithTechnicalStreamsSchema } from "@/api/schemas/media-file-technical.schema";
import { MediaFileArtifactParams, MediaFileIdParams, OperationIdParams } from "@/api/schemas/route-params.schema";
import { assertRouteMediaAccess } from "@/api/utils/access-context.utils";
import { actorContext } from "@/api/utils/audit-context.utils";
import { attachmentResponse } from "@/api/utils/binary-response.utils";
import { toResourceActionContext } from "@/services/auth/resource-actions.service";
import { mediaService } from "@/services/media/media-files/media-files.service";
import { serverCapabilitiesService } from "@/services/server/server-capabilities.service";
import { DomainError } from "@/utils/domain.errors";

export const mediaFilesRoutes = new Elysia({
	prefix: "/media-files",
	tags: ["Media Files"],
})
	.use(commonModel)
	.use(authMiddleware)
	.model({
		// Keep requested relation fields (e.g. audioStreams, colorRange) in the serialized response.
		"media-file.schema": MediaFileWithTechnicalStreamsSchema,
		"media-files.paginated.schema": PaginatedResponseSchema(MediaFileWithTechnicalStreamsSchema),
		"media-files.create.body": CreateMediaFileSchema,
		"media-files.update.body": UpdateMediaFileSchema,
		"media-files.reassign.body": ReassignMediaFileSchema,
		"media-files.audit.status": MediaFileAuditStatusSchema,
	})
	.guard({ auth: true })
	.get(
		"/audit",
		async ({ status, user, request }) => {
			// State-changing GET: browsers send this header cross-site, so refuse it
			// instead of letting a link/navigation queue a server-wide sweep.
			if (request.headers.get("sec-fetch-site") === "cross-site") {
				throw new DomainError("forbidden", "Cross-site requests cannot queue the media audit", { code: "media.audit_cross_site" });
			}

			return status(202, await mediaService.queueAudit(actorContext({ user, request })));
		},
		{
			adminOnly: true,
			rateLimit: routeLimit("media-files-audit", 10),
			deduplicate: {},
			response: { ...ROUTE_ERRORS.ADMIN, 202: OperationQueuedResponseSchema },
			detail: {
				description:
					"Queue a full media-file audit (metadata mismatches, sequel errors, year discrepancies). Returns 202; poll GET /media-files/audit/:operationId for the report.",
			},
		},
	)
	.get("/audit/:operationId", async ({ params }) => await mediaService.getAuditStatus(params.operationId), {
		adminOnly: true,
		params: OperationIdParams,
		response: { ...ROUTE_ERRORS.ADMIN, 200: "media-files.audit.status" },
		detail: {
			description: "Poll a queued media-file audit operation; `result` is populated once it completes.",
		},
	})
	.get("/", async ({ query }) => await mediaService.getAll(query), {
		query: listQuerySchema({ filters: MediaFileFiltersSchema, sorting: MediaFileSortingSchema }),
		response: { ...ROUTE_ERRORS.AUTH, 200: "media-files.paginated.schema" },
		// Bursty browse traffic repeats the same page seconds apart; the key already
		// carries the session and profile, and catalog/media writes flush it.
		...cached({ maxAge: 10, private: true }),
		detail: {
			description: "Retrieve a paginated list of media files with extensive filtering by library, metadata, and technical properties.",
		},
	})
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
		async ({ params, user, request }) => {
			return await mediaService.deleteMarkers(params.mediaFileId, actorContext({ user, request }));
		},
		{
			adminOnly: true,
			params: MediaFileIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "success.response" },
			detail: {
				description: "Delete all timeline markers for a media file.",
			},
		},
	)
	.get(
		"/:mediaFileId",
		async ({ params, query, user, profile }) =>
			await mediaService.getById(params.mediaFileId, query, toResourceActionContext(user, profile, serverCapabilitiesService.get())),
		{
			params: MediaFileIdParams,
			query: "fields.schema",
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "media-file.schema" },
			detail: {
				description: "Retrieve technical details about a specific media file by its ID.",
			},
		},
	)
	.post(
		"/:mediaFileId/refresh",
		async ({ params, status, user, request }) =>
			status(202, await mediaService.refresh(params.mediaFileId, actorContext({ user, request }))),
		{
			adminOnly: true,
			params: MediaFileIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 202: OperationQueuedResponseSchema },
			detail: {
				description: "Refresh technical stream data with ffprobe and metadata from the linked provider.",
			},
		},
	)
	.post(
		"/:mediaFileId/scan",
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
				200: t.Object({
					exists: t.Boolean(),
					readable: t.Boolean(),
					sizeBytes: t.Nullable(t.Integer()),
					probeSuccess: t.Boolean(),
					probeErrorCode: t.Nullable(t.String()),
					decodeSuccess: t.Boolean(),
					decodeErrorCode: t.Nullable(t.String()),
					isEnabled: t.Boolean(),
				}),
				...ROUTE_ERRORS.ADMIN_NOT_FOUND,
			},
			detail: {
				description: "Verify media file existence, readability, ffprobe compatibility, and run a quick decode integrity check.",
			},
		},
	)
	.delete(
		"/:mediaFileId",
		async ({ params, user, request }) => await mediaService.delete(params.mediaFileId, actorContext({ user, request })),
		{
			adminOnly: true,
			params: MediaFileIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "success.response" },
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
