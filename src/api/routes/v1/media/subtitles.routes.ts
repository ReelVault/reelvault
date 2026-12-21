import {
	BulkResultSchema,
	BulkSubtitleDeleteSchema,
	CreateSubtitleRequestSchema,
	PageResponseSchema,
	SubtitleFiltersSchema,
	SubtitleProviderDownloadRequestSchema,
	SubtitleProviderInfoSchema,
	SubtitleSortingSchema,
	UpdateSubtitleRequestSchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { cacheControlFor, cached, type CacheOptions } from "@/api/middleware/cache/response-cache.middleware";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { BinaryNotModifiedSchema, commonModel, PaginationSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { IdParams, ProviderIdParams } from "@/api/schemas/common/route-params.schema";
import { SubtitleWithFlagsSchema } from "@/api/schemas/media/media-file-technical.schema";
import { assertRouteMediaAccess } from "@/api/utils/access-context.utils";
import { binaryFileResponse } from "@/api/utils/binary-response.utils";
import { mergeVary } from "@/api/utils/http-response.utils";
import { SUBTITLE_UPLOAD_MAX_SIZE } from "@/config/server/server.constants";
import { subtitlesService } from "@/modules/subtitles/core/subtitles.service";

const SUBTITLE_CONTENT_CACHE_OPTIONS: CacheOptions = { maxAge: 300, private: true };
const SUBTITLE_CACHE_CONTROL = cacheControlFor(SUBTITLE_CONTENT_CACHE_OPTIONS);

/** The multipart member of the merged write body: one file plus the track it becomes. */
const SubtitleUploadBodySchema = t.Object(
	{
		mediaFileId: t.String({ minLength: 1 }),
		language: t.String({ minLength: 2, maxLength: 16 }),
		label: t.Optional(t.String({ maxLength: 100 })),
		file: t.File({ maxSize: SUBTITLE_UPLOAD_MAX_SIZE }),
	},
	{ $id: "SubtitleUploadBody" },
);

export const subtitlesRoutes = new Elysia({ prefix: "/subtitles", tags: ["Subtitles"] })
	.use(commonModel)
	.use(authMiddleware)
	.model({
		"subtitle.schema": SubtitleWithFlagsSchema,
		"subtitles.paginated.schema": PageResponseSchema(SubtitleWithFlagsSchema),
		"subtitle.create.body": CreateSubtitleRequestSchema,
		"subtitle.update.body": UpdateSubtitleRequestSchema,
	})
	.guard({ auth: true, profileUnlessOpenAccount: true })
	.post(
		"/",
		async ({ body, status }) => {
			if ("file" in body) {
				return status(
					201,
					await subtitlesService.upload(
						{
							mediaFileId: body.mediaFileId,
							language: body.language,
							...(body.label === undefined ? {} : { label: body.label }),
						},
						body.file,
					),
				);
			}
			if ("providerId" in body) return await subtitlesService.downloadFromProvider(body);

			return status(201, await subtitlesService.create(body));
		},
		{
			rateLimit: routeLimit("subtitle-write", 30),
			adminOnly: true,
			body: t.Union([CreateSubtitleRequestSchema, SubtitleProviderDownloadRequestSchema, SubtitleUploadBodySchema]),
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "subtitle.schema", 201: "subtitle.schema" },
			detail: {
				operationId: "createSubtitle",
				summary: "Create or upload a subtitle",
				description:
					"Create a subtitle record (JSON), store an uploaded SRT, WebVTT or ASS file (multipart `file`, up to 1 MB), or download one through an installed provider (JSON `{ mediaFileId, providerId, resultId }`).",
			},
		},
	)
	.get("/", async ({ query, profile }) => await subtitlesService.getAll(query, profile?.id), {
		query: t.Composite([PaginationSchema, SubtitleFiltersSchema, SubtitleSortingSchema]),
		response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 200: "subtitles.paginated.schema" },
		...cached({ maxAge: 60, private: true }),
		detail: {
			operationId: "listSubtitles",
			summary: "Retrieve a paginated list of subtitles",
			description: "Retrieve a paginated list of subtitles.",
		},
	})
	.get(
		"/:id/content",
		async ({ params, request, user, profile, set }) => {
			// The response-cache macro seeded this private Vary before the handler
			// ran (its cache never stores binary Responses); keep it identical.
			set.headers.vary = mergeVary(set.headers.vary, "Accept-Encoding, Cookie");

			// Subtitle content is stream-adjacent: it must honour the same plugin
			// access policies (e.g. parental control) as the media stream itself,
			// not just "is signed in".
			const mediaFileId = await subtitlesService.getSubtitleMediaFileId(params.id);

			// awaits: sequential — access is checked before the subtitle content is read
			await assertRouteMediaAccess({ user, profile }, mediaFileId, "subtitle");
			const content = await subtitlesService.getContent(params.id, request.signal);

			return binaryFileResponse(content.file, content.contentType, SUBTITLE_CACHE_CONTROL, request.headers.get("if-none-match"), {
				headers: set.headers,
			});
		},
		{
			profileRequired: true,
			// Each miss spawns an FFmpeg extraction; cap the request rate per profile.
			rateLimit: routeLimit("subtitle-content", 30),
			params: IdParams,
			deduplicate: {},
			response: { 400: "error.response", ...BinaryNotModifiedSchema, ...ROUTE_ERRORS.NOT_FOUND },
			detail: {
				operationId: "getSubtitleContent",
				summary: "Read a downloaded subtitle without exposing its storage path",
				description: "Read a downloaded subtitle without exposing its storage path.",
			},
		},
	)
	.get(
		"/:id",
		async ({ params, user, profile }) => {
			const subtitle = await subtitlesService.getById(params.id);
			// Subtitle metadata is stream-adjacent: apply the full media access
			// policy (playback block, rating ceiling and plugin read policy).
			await assertRouteMediaAccess({ user, profile }, subtitle.mediaFileId, "subtitle");

			return subtitle;
		},
		{
			params: IdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.FORBIDDEN_NOT_FOUND, 200: "subtitle.schema" },
			...cached({ maxAge: 60, private: true }),
			detail: {
				operationId: "getSubtitle",
				summary: "Retrieve detailed information about a specific subtitle by its ID",
				description: "Retrieve detailed information about a specific subtitle by its ID.",
			},
		},
	)
	.patch("/:id", async ({ params, body }) => await subtitlesService.update(params.id, body), {
		rateLimit: routeLimit("subtitle-update", 30),
		adminOnly: true,
		params: IdParams,
		body: "subtitle.update.body",
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "subtitle.schema" },
		detail: {
			operationId: "updateSubtitle",
			summary: "Modify an existing subtitle record",
			description: "Modify an existing subtitle record.",
		},
	})
	.post("/bulk-delete", async ({ body }) => await subtitlesService.bulkDelete(body.ids), {
		adminOnly: true,
		rateLimit: routeLimit("subtitles-bulk-delete", 30),
		body: BulkSubtitleDeleteSchema,
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: BulkResultSchema },
		detail: {
			operationId: "bulkDeleteSubtitles",
			summary: "Permanently remove up to 200 subtitle records",
			description:
				"Permanently remove up to 200 subtitle records. Each id reports its own outcome, so one failure does not stop the others.",
		},
	})
	.delete(
		"/:id",
		async ({ params, set }) => {
			await subtitlesService.delete(params.id);
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("subtitle-delete", 30),
			adminOnly: true,
			params: IdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "deleteSubtitle",
				summary: "Permanently remove a subtitle record",
				description: "Permanently remove a subtitle record.",
			},
		},
	);

/** The installed subtitle providers and whether each one is on. */
export const subtitleProvidersRoutes = new Elysia({ prefix: "/subtitle-providers", tags: ["Subtitles"] })
	.use(commonModel)
	.use(authMiddleware)
	.guard({ auth: true, profileUnlessOpenAccount: true })
	.get("/", async () => await subtitlesService.getProviders(), {
		response: { ...ROUTE_ERRORS.AUTH, 200: t.Array(SubtitleProviderInfoSchema) },
		detail: {
			operationId: "listSubtitleProviders",
			summary: "List the subtitle providers",
			description: "List installed subtitle providers and whether each one is on.",
		},
	})
	.patch("/:providerId", async ({ params, body }) => await subtitlesService.setProviderEnabled(params.providerId, body.enabled), {
		rateLimit: routeLimit("subtitle-provider-update", 30),
		adminOnly: true,
		params: ProviderIdParams,
		body: t.Object({ enabled: t.Boolean() }),
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: SubtitleProviderInfoSchema },
		detail: {
			operationId: "updateSubtitleProvider",
			summary: "Turn a subtitle provider on or off",
			description: "Turn a subtitle provider on or off. An off provider is not searched and cannot be downloaded from.",
		},
	});
