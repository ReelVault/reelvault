import {
	BulkRefreshItemSchema,
	DownloadJobSchema,
	DownloadSeasonQueueResultSchema,
	MyDownloadsResponseSchema,
	PrepareDownloadSchema,
	QueueSeasonDownloadSchema,
	SuccessResponseSchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";
import { authMiddleware } from "@/api/middleware/auth.middleware";
import { routeLimit } from "@/api/middleware/rate-limit.middleware";
import { commonModel, ROUTE_ERRORS } from "@/api/schemas/common.schema";
import { JobIdParams, MetadataIdParams } from "@/api/schemas/route-params.schema";
import { assertRouteMediaAccess, requireProfileId } from "@/api/utils/access-context.utils";
import { attachmentResponse } from "@/api/utils/binary-response.utils";
import { downloadsService } from "@/modules/downloads/downloads.service";
import { getPermissions } from "@/services/auth/permission.service";

/** The SDK job DTO predates pins, so the list composes the pin flag locally. */
const MyDownloadsWithPinsResponseSchema = t.Object({
	...MyDownloadsResponseSchema.properties,
	data: t.Array(t.Composite([DownloadJobSchema, t.Object({ pinned: t.Boolean() })])),
});
const AutoDeletePreviewSchema = t.Object({ count: t.Integer({ minimum: 0 }) });
const PinBodySchema = t.Object({ pinned: t.Boolean() });
const PinResultSchema = t.Object({ success: t.Literal(true), pinned: t.Boolean() });

const SmartDownloadEpisodeSchema = t.Object({
	episodeId: t.String(),
	mediaFileId: t.String(),
	seasonNumber: t.Integer(),
	episodeNumber: t.Integer(),
});
const SmartDownloadPlanSchema = t.Object({
	metadataId: t.String(),
	total: t.Integer({ minimum: 0 }),
	downloaded: t.Integer({ minimum: 0 }),
	remaining: t.Integer({ minimum: 0 }),
	progress: t.String(),
	queue: t.Array(SmartDownloadEpisodeSchema),
});
const SmartDownloadQueueResponseSchema = t.Object({
	plan: SmartDownloadPlanSchema,
	results: t.Array(BulkRefreshItemSchema),
});
const SmartDownloadLimitQuery = t.Object({ limit: t.Optional(t.Integer({ minimum: 1, maximum: 20 })) });
const SmartDownloadBodySchema = t.Object({
	metadataId: t.String({ minLength: 1, maxLength: 64 }),
	quality: t.Optional(t.String()),
	limit: t.Optional(t.Integer({ minimum: 1, maximum: 20 })),
});

export const downloadsRoutes = new Elysia({ prefix: "/downloads", tags: ["Downloads"] })
	.use(commonModel)
	.use(authMiddleware)
	.guard({ auth: true, profileRequired: true })
	.get("/", async ({ profile, user }) => await downloadsService.list(requireProfileId(profile), getPermissions(user)), {
		response: { ...ROUTE_ERRORS.AUTH, 200: MyDownloadsWithPinsResponseSchema },
		detail: { description: "List the calling profile's offline downloads, including their pin state." },
	})
	.get("/auto-delete/preview", async () => await downloadsService.previewAutoDeleteWatched(), {
		rateLimit: routeLimit("downloads-auto-delete-preview", 30),
		response: { ...ROUTE_ERRORS.AUTH, 200: AutoDeletePreviewSchema },
		detail: {
			description: "Count the finished downloads that the watched-retention sweep would delete right now.",
		},
	})
	.post(
		"/prepare",
		async ({ body, user, profile }) => {
			await assertRouteMediaAccess({ user, profile }, body.mediaFileId, "download");

			return await downloadsService.prepare(requireProfileId(profile), body.mediaFileId, body.quality, getPermissions(user));
		},
		{
			rateLimit: routeLimit("downloads-prepare", 10),
			body: PrepareDownloadSchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 429: "error.response", 200: DownloadJobSchema },
			detail: { description: "Prepare an offline (MP4) download of a media file." },
		},
	)
	.post(
		"/seasons",
		async ({ body, user, profile }) =>
			await downloadsService.queueSeason(requireProfileId(profile), body, (mediaFileId) =>
				assertRouteMediaAccess({ user, profile }, mediaFileId, "download"),
			),
		{
			rateLimit: routeLimit("downloads-queue-season", 10),
			body: QueueSeasonDownloadSchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 429: "error.response", 200: DownloadSeasonQueueResultSchema },
			detail: {
				description:
					"Queue every episode of a season for offline download. Each episode reports its own outcome. A season larger than the free storage is refused unless `force` is set.",
			},
		},
	)
	.get(
		"/smart/:metadataId/plan",
		async ({ params, query, profile }) =>
			await downloadsService.smartDownloadPlan(requireProfileId(profile), { metadataId: params.metadataId, limit: query.limit }),
		{
			rateLimit: routeLimit("downloads-smart-plan", 30),
			params: MetadataIdParams,
			query: SmartDownloadLimitQuery,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: SmartDownloadPlanSchema },
			detail: {
				description: "Preview a series' smart-download queue from its first unwatched episode, with downloaded/total progress.",
			},
		},
	)
	.post(
		"/smart",
		async ({ body, user, profile }) =>
			await downloadsService.queueSmartDownloads(requireProfileId(profile), body, (mediaFileId) =>
				assertRouteMediaAccess({ user, profile }, mediaFileId, "download"),
			),
		{
			rateLimit: routeLimit("downloads-smart-queue", 10),
			body: SmartDownloadBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 429: "error.response", 200: SmartDownloadQueueResponseSchema },
			detail: {
				description:
					"Queue a bounded FIFO window of a series' remaining episodes for offline download, starting at the first unwatched one. Already downloaded episodes are skipped.",
			},
		},
	)
	.get(
		"/:jobId/status",
		async ({ params, profile, user }) =>
			await downloadsService.getJobViewForProfile(params.jobId, requireProfileId(profile), getPermissions(user)),
		{
			params: JobIdParams,
			response: { 200: t.Nullable(DownloadJobSchema), 404: "error.response" },
			detail: { description: "Status of a single download job owned by the calling profile." },
		},
	)
	.put(
		"/:jobId/pin",
		async ({ params, body, profile }) => {
			await downloadsService.setPinnedForProfile(params.jobId, requireProfileId(profile), body.pinned);

			return { success: true as const, pinned: body.pinned };
		},
		{
			rateLimit: routeLimit("downloads-pin", 30),
			params: JobIdParams,
			body: PinBodySchema,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: PinResultSchema },
			detail: { description: "Pin or unpin one of the calling profile's downloads; pinned downloads survive the watched sweep." },
		},
	)
	.get(
		"/:jobId/file",
		async ({ params, profile }) => {
			const result = await downloadsService.resolveFileForProfile(params.jobId, requireProfileId(profile));

			return attachmentResponse(result.blob, {
				filename: result.fileName,
				contentType: "video/mp4",
				rfc5987: true,
				headers: { "Cache-Control": "no-store" },
			});
		},
		{
			params: JobIdParams,
			detail: { description: "Download the finished MP4 file (completed jobs only)." },
		},
	)
	.post("/:jobId/cancel", async ({ params, profile }) => await downloadsService.cancelForProfile(params.jobId, requireProfileId(profile)), {
		params: JobIdParams,
		response: { 200: SuccessResponseSchema, 404: "error.response", 409: "error.response" },
		detail: { description: "Cancel a pending or running download; its partial file is removed." },
	})
	.post(
		"/:jobId/retry",
		async ({ params, user, profile }) => {
			const mediaFileId = await downloadsService.mediaFileIdForProfile(params.jobId, requireProfileId(profile));
			await assertRouteMediaAccess({ user, profile }, mediaFileId, "download");

			return await downloadsService.retryForProfile(params.jobId, requireProfileId(profile), getPermissions(user));
		},
		{
			rateLimit: routeLimit("downloads-retry", 10),
			params: JobIdParams,
			response: { 200: DownloadJobSchema, 404: "error.response", 409: "error.response" },
			detail: { description: "Queue a new download of the same file and quality after a failed or cancelled one." },
		},
	)
	.delete("/:jobId", async ({ params, profile }) => await downloadsService.deleteForProfile(params.jobId, requireProfileId(profile)), {
		params: JobIdParams,
		response: { 200: SuccessResponseSchema, 404: "error.response" },
		detail: { description: "Delete a download (and its file) owned by the calling profile." },
	});
