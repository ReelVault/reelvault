import {
	MarkerImportResultSchema,
	MediaMarkerFiltersSchema,
	MediaMarkerListQuerySchema,
	MediaMarkerSchema,
	PageResponseSchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { BinaryResponseSchema, commonModel, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { actorContext } from "@/api/utils/audit-context.utils";
import { attachmentResponse } from "@/api/utils/binary-response.utils";
import { MARKER_IMPORT_MAX_BYTES } from "@/config/server/server.constants";
import { mediaService } from "@/services/media/media-files/media-files.service";

export const markersRoutes = new Elysia({
	prefix: "/markers",
	tags: ["Media Markers"],
})
	.use(commonModel)
	.use(authMiddleware)
	.get(
		"/export",
		async ({ query }) => {
			const text = await mediaService.exportMarkers(query);

			return attachmentResponse(text, { filename: "media-markers.ndjson", contentType: "application/x-ndjson; charset=utf-8" });
		},
		{
			adminOnly: true,
			query: MediaMarkerFiltersSchema,
			// Attachment download: the handler returns a Response, not JSON.
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, ...BinaryResponseSchema },
			detail: {
				operationId: "getMarkersExport",
				summary: "Download timeline markers as NDJSON",
				description:
					"Download every timeline marker matching the filters as NDJSON, one marker per line, for backup or for moving them to another server.",
			},
		},
	)
	.post(
		"/import",
		async ({ body, user, request }) => {
			return await mediaService.importMarkers(body, actorContext({ user, request }));
		},
		{
			rateLimit: routeLimit("media-file-markers-import", 10),
			adminOnly: true,
			// Sent as text/plain; a larger file than this is refused by the schema.
			body: t.String({ maxLength: MARKER_IMPORT_MAX_BYTES }),
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: MarkerImportResultSchema },
			detail: {
				operationId: "importMarkers",
				summary: "Replace the timeline markers of every media file named in an NDJSON body (text/plain)",
				description:
					"Replace the timeline markers of every media file named in an NDJSON body (text/plain). The whole file is checked before anything is written.",
			},
		},
	)
	.get(
		"/",
		async ({ query }) => {
			return await mediaService.listAllMarkers(query);
		},
		{
			adminOnly: true,
			query: MediaMarkerListQuerySchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: PageResponseSchema(MediaMarkerSchema) },
			detail: {
				operationId: "listMarkers",
				summary: "List timeline markers across all media files (admin)",
				description:
					"List timeline markers across all media files (admin). `type`, `source` and `q` filter and `limit` sets the page size and `page` picks the page; the filters run in the database query.",
			},
		},
	);
