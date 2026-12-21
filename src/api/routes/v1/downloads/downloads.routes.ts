import {
	type ApiKeyScope,
	AutoDeletePreviewSchema,
	BulkCreateDownloadsBodySchema,
	BulkDownloadsBodySchema,
	BulkResultSchema,
	DownloadJobSchema,
	DownloadPlanQuerySchema,
	DOWNLOADS_LIST_INCLUDES,
	DownloadsListItemSchema,
	DownloadsListQuerySchema,
	DownloadsListResponseSchema,
	IncludeQuerySchema,
	type Permission,
	PinDownloadBodySchema,
	PinDownloadResultSchema,
	PrepareDownloadSchema,
	SmartDownloadPlanSchema,
	SmartDownloadQueueResponseSchema,
	SuccessResponseSchema,
	type User,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { BinaryResponseSchema, commonModel, FieldsSchema, projectedResponseSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { JobIdParams } from "@/api/schemas/common/route-params.schema";
import { assertRouteMediaAccess, createRouteMediaAccessChecker, requireProfileId } from "@/api/utils/access-context.utils";
import { attachmentResponse } from "@/api/utils/binary-response.utils";
import { projectDownloadView } from "@/modules/downloads/download-view.mapper";
import { downloadsService } from "@/modules/downloads/downloads.service";
import { getPermissions } from "@/services/auth/permissions/permission.service";
import { parseMetadataIncludes } from "@/services/catalog/metadata/records/metadata-state.reader";
import { DomainError } from "@/utils/errors/domain.errors";

/** `GET /` response: the page envelope and quota around the job rows. */
const DownloadsListPageSchema = t.Object({
	...DownloadsListResponseSchema.properties,
	data: t.Array(projectedResponseSchema(DownloadsListItemSchema)),
});

/** The `include` values the list route accepts; every fragment is off by default. */
const DOWNLOADS_LIST_INCLUDE_NAMES: ReadonlySet<string> = new Set(DOWNLOADS_LIST_INCLUDES);

/** The pin and display fields `include=display` adds to the job core. */
/** The title fields of a download row, answered only with `include=display`; the pin is core on the detail read. */
const DETAIL_DISPLAY_FIELDS = ["type", "mediaType", "title", "seasonNumber", "episodeNumber", "episodeTitle"] as const;

function pruneDownloadDetail<T extends object>(row: T, included: ReadonlySet<string>): T {
	if (included.has("display")) return row;

	const base = { ...row };
	for (const field of DETAIL_DISPLAY_FIELDS) Reflect.deleteProperty(base, field);

	return base;
}

const DISPLAY_FIELDS = ["pinned", "type", "mediaType", "title", "seasonNumber", "episodeNumber", "episodeTitle"] as const;

/** Drops the pin and display fields unless `include=display` asked for them; `fields` already narrowed the row. */
function pruneDownloadsRow<T extends object>(row: T, included: ReadonlySet<string>): T {
	if (included.has("display")) return row;

	const base = { ...row };
	for (const field of DISPLAY_FIELDS) Reflect.deleteProperty(base, field);

	return base;
}

/** Download actions are writes: a read-only API key gets none, matching the resolver's non-GET refusal. */
function actionPermissions(user: User | null | undefined, apiKey: { scope: ApiKeyScope } | null | undefined): Permission[] {
	if (apiKey?.scope === "read_only") return [];

	return getPermissions(user);
}

export const downloadsRoutes = new Elysia({ prefix: "/me/downloads", tags: ["Downloads"] })
	.use(commonModel)
	.use(authMiddleware)
	.guard({ auth: true, profileRequired: true })
	.get(
		"/",
		async ({ query, profile, user, apiKey }) => {
			const included = parseMetadataIncludes(query.include, DOWNLOADS_LIST_INCLUDE_NAMES);
			const page = await downloadsService.list(requireProfileId(profile), query, actionPermissions(user, apiKey), included);

			return { ...page, data: page.data.map((row) => pruneDownloadsRow(row, included)) };
		},
		{
			query: t.Composite([DownloadsListQuerySchema, FieldsSchema, IncludeQuerySchema]),
			response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 200: DownloadsListPageSchema },
			detail: {
				operationId: "listMeDownloads",
				summary: "List the calling profile's downloads",
				description:
					"Page through the calling profile's offline downloads, filtered by status/type/text and sorted server-side, with the storage quota. Each row is the job core by default; `include=display` adds its pin and display fields. `fields` projects each row. An unknown include value answers 400 `validation.invalid_include`.",
			},
		},
	)
	.get("/auto-delete/preview", async ({ profile }) => await downloadsService.previewAutoDeleteWatched(requireProfileId(profile)), {
		rateLimit: routeLimit("downloads-auto-delete-preview", 30),
		response: { ...ROUTE_ERRORS.AUTH, 200: AutoDeletePreviewSchema },
		detail: {
			operationId: "getMeDownloadsAutoDeletePreview",
			summary: "Count the finished downloads that the watched-retention sweep would delete right now",
			description: "Count the finished downloads that the watched-retention sweep would delete right now.",
		},
	})
	.post(
		"/",
		async ({ body, user, profile, apiKey }) => {
			await assertRouteMediaAccess({ user, profile }, body.mediaFileId, "download");

			return await downloadsService.prepare(requireProfileId(profile), body.mediaFileId, body.quality, actionPermissions(user, apiKey));
		},
		{
			rateLimit: routeLimit("downloads-prepare", 10),
			body: PrepareDownloadSchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 429: "error.response", 200: DownloadJobSchema },
			detail: {
				operationId: "createMeDownload",
				summary: "Prepare a download",
				description: "Prepare an offline (MP4) download of a media file for the active profile.",
			},
		},
	)
	.post(
		"/bulk-cancel",
		async ({ body, user, profile, apiKey }) =>
			await downloadsService.bulk(
				requireProfileId(profile),
				{ action: "cancel", jobIds: body.ids },
				(mediaFileId) => assertRouteMediaAccess({ user, profile }, mediaFileId, "download"),
				actionPermissions(user, apiKey),
			),
		{
			rateLimit: routeLimit("downloads-bulk-cancel", 30),
			body: BulkDownloadsBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 429: "error.response", 200: BulkResultSchema },
			detail: {
				operationId: "bulkCancelMeDownloads",
				summary: "Cancel downloads",
				description:
					"Cancel downloads — up to 50 of the calling profile's downloads in one bounded request. Each job reports its own outcome.",
			},
		},
	)
	.post(
		"/bulk-retry",
		async ({ body, user, profile, apiKey }) =>
			await downloadsService.bulk(
				requireProfileId(profile),
				{ action: "retry", jobIds: body.ids },
				(mediaFileId) => assertRouteMediaAccess({ user, profile }, mediaFileId, "download"),
				actionPermissions(user, apiKey),
			),
		{
			rateLimit: routeLimit("downloads-bulk-retry", 30),
			body: BulkDownloadsBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 429: "error.response", 200: BulkResultSchema },
			detail: {
				operationId: "bulkRetryMeDownloads",
				summary: "Retry downloads",
				description:
					"Retry downloads — up to 50 of the calling profile's downloads in one bounded request. Each job reports its own outcome.",
			},
		},
	)
	.post(
		"/bulk-delete",
		async ({ body, user, profile, apiKey }) =>
			await downloadsService.bulk(
				requireProfileId(profile),
				{ action: "delete", jobIds: body.ids },
				(mediaFileId) => assertRouteMediaAccess({ user, profile }, mediaFileId, "download"),
				actionPermissions(user, apiKey),
			),
		{
			rateLimit: routeLimit("downloads-bulk-delete", 30),
			body: BulkDownloadsBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 429: "error.response", 200: BulkResultSchema },
			detail: {
				operationId: "bulkDeleteMeDownloads",
				summary: "Delete downloads",
				description:
					"Delete downloads — up to 50 of the calling profile's downloads in one bounded request. Each job reports its own outcome.",
			},
		},
	)
	.post(
		"/bulk-create",
		async ({ body, user, profile }) => {
			const profileId = requireProfileId(profile);
			// One checker for the whole bulk request: the profile policy resolves once,
			// the rating and plugin decisions stay per episode.
			const assertAccess = createRouteMediaAccessChecker({ user, profile }, "download");
			if (body.scope === "season") {
				return await downloadsService.queueSeason(profileId, body, assertAccess);
			}
			if (body.dryRun === true)
				return await downloadsService.smartDownloadPlan(profileId, { metadataId: body.metadataId, limit: body.limit });

			return await downloadsService.queueSmartDownloads(profileId, body, assertAccess);
		},
		{
			rateLimit: routeLimit("downloads-bulk-create", 20),
			body: BulkCreateDownloadsBodySchema,
			response: {
				...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND,
				429: "error.response",
				200: t.Union([BulkResultSchema, SmartDownloadQueueResponseSchema, SmartDownloadPlanSchema]),
			},
			detail: {
				operationId: "bulkCreateMeDownloads",
				summary: "Queue many downloads",
				description:
					"Queue several downloads for offline use, chosen by `scope`. `season` queues every episode of a season, each reporting its own outcome, and refuses a season larger than the free storage unless `force` is set. `next-episodes` queues a bounded window of a series' remaining episodes from the first unwatched one, skipping those already downloaded; with `dryRun: true` it returns the plan (queue, downloaded and total progress) and queues nothing.",
			},
		},
	)
	.get(
		"/plan",
		async ({ query, profile }) =>
			await downloadsService.smartDownloadPlan(requireProfileId(profile), { metadataId: query.metadataId, limit: query.count }),
		{
			query: DownloadPlanQuerySchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 200: SmartDownloadPlanSchema },
			detail: {
				operationId: "getMeDownloadPlan",
				summary: "Plan the next-episodes download",
				description:
					"The dry-run plan of `scope: next-episodes` for a series: the queue window, downloaded and total progress; queues nothing. `count` bounds the window.",
			},
		},
	)
	.get(
		"/:jobId",
		async ({ params, query, profile, user, apiKey }) => {
			const included = parseMetadataIncludes(query.include, DOWNLOADS_LIST_INCLUDE_NAMES);
			const view = await downloadsService.getJobViewForProfile(params.jobId, requireProfileId(profile), actionPermissions(user, apiKey), {
				included,
				fields: query.fields,
			});
			if (view === null) {
				throw new DomainError("not_found", "Download was not found", { code: "downloads.not_found", params: { jobId: params.jobId } });
			}

			return pruneDownloadDetail(projectDownloadView(view, query.fields), included);
		},
		{
			params: JobIdParams,
			query: t.Composite([FieldsSchema, IncludeQuerySchema]),
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 200: projectedResponseSchema(DownloadsListItemSchema) },
			detail: {
				operationId: "getMeDownload",
				summary: "Read one download",
				description:
					"Poll a single download job owned by the calling profile. `fields` projects the job, and `include=display` adds its title and episode fields; the pin is always answered. A missing or not-owned job answers 404. An unknown include value answers 400 `validation.invalid_include`.",
			},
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
			body: PinDownloadBodySchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 200: PinDownloadResultSchema },
			detail: {
				operationId: "putMeDownloadPin",
				summary: "Pin or unpin one of the calling profile's downloads; pinned downloads survive the watched sweep",
				description: "Pin or unpin one of the calling profile's downloads; pinned downloads survive the watched sweep.",
			},
		},
	)
	.get(
		"/:jobId/file",
		async ({ params, user, profile }) => {
			const profileId = requireProfileId(profile);
			const owned = await downloadsService.ownedDownloadForProfile(params.jobId, profileId);
			// awaits: sequential — access is checked before the file is resolved
			await assertRouteMediaAccess({ user, profile }, owned.mediaFileId, "download");
			const result = await downloadsService.resolveFileForRow(owned);

			return attachmentResponse(result.blob, {
				filename: result.fileName,
				contentType: "video/mp4",
				rfc5987: true,
				headers: { "Cache-Control": "no-store" },
			});
		},
		{
			params: JobIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.FORBIDDEN_NOT_FOUND, ...BinaryResponseSchema },
			detail: {
				operationId: "getMeDownloadFile",
				summary: "Download the finished MP4 file (completed jobs only)",
				description: "Download the finished MP4 file (completed jobs only).",
			},
		},
	)
	.post("/:jobId/cancel", async ({ params, profile }) => await downloadsService.cancelForProfile(params.jobId, requireProfileId(profile)), {
		rateLimit: routeLimit("downloads-cancel", 30),
		params: JobIdParams,
		response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 404: "error.response", 409: "error.response", 200: SuccessResponseSchema },
		detail: {
			operationId: "cancelMeDownload",
			summary: "Cancel a pending or running download; its partial file is removed",
			description: "Cancel a pending or running download; its partial file is removed.",
		},
	})
	.post(
		"/:jobId/retry",
		async ({ params, user, profile, apiKey }) => {
			const owned = await downloadsService.ownedDownloadForProfile(params.jobId, requireProfileId(profile));
			await assertRouteMediaAccess({ user, profile }, owned.mediaFileId, "download");

			return await downloadsService.retryForRow(owned, actionPermissions(user, apiKey));
		},
		{
			rateLimit: routeLimit("downloads-retry", 10),
			params: JobIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.FORBIDDEN_CONFLICT, 200: DownloadJobSchema },
			detail: {
				operationId: "retryMeDownload",
				summary: "Queue a new download of the same file and quality after a failed or cancelled one",
				description: "Queue a new download of the same file and quality after a failed or cancelled one.",
			},
		},
	)
	.delete(
		"/:jobId",
		async ({ params, profile, set }) => {
			await downloadsService.deleteForProfile(params.jobId, requireProfileId(profile));
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("downloads-delete", 30),
			params: JobIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "deleteMeDownload",
				summary: "Delete a download (and its file) owned by the calling profile",
				description: "Delete a download (and its file) owned by the calling profile.",
			},
		},
	);
