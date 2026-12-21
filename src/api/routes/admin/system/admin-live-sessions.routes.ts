import {
	AdminEndedLiveSessionsResponseSchema,
	AdminLiveActivityResponseSchema,
	BulkResultSchema,
	BulkTerminateSessionsSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";

import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { BinaryResponseSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { SessionIdParams } from "@/api/schemas/common/route-params.schema";
import { attachmentResponse } from "@/api/utils/binary-response.utils";
import { ENDED_SESSION_HISTORY_LIMIT } from "@/modules/streaming/runtime/ended-session.history";
import { adminLiveSessionsService } from "@/services/admin/live-sessions/admin-live-sessions.service";

/** How many ended sessions the history returns when the request does not ask for a count. */
const ENDED_SESSIONS_PAGE = 50;

export const adminLiveSessionsRoutes = adminShell({ prefix: "/live-activity" })
	.get(
		"",
		async () => {
			return await adminLiveSessionsService.getLiveActivity();
		},
		{
			rateLimit: routeLimit("admin-live-activity", 120),
			response: { ...ROUTE_ERRORS.ADMIN, 200: AdminLiveActivityResponseSchema },
			detail: {
				operationId: "getAdminLiveActivity",
				summary: "Get real-time live streaming sessions and active connected devices",
				description: "Get real-time live streaming sessions and active connected devices.",
			},
		},
	)
	.get("/history", async ({ query }) => await adminLiveSessionsService.getEndedSessions(query.limit ?? ENDED_SESSIONS_PAGE), {
		rateLimit: routeLimit("admin-live-activity-history", 120),
		query: t.Optional(t.Object({ limit: t.Optional(t.Integer({ minimum: 1, maximum: ENDED_SESSION_HISTORY_LIMIT })) })),
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: AdminEndedLiveSessionsResponseSchema },
		detail: {
			operationId: "getAdminLiveActivityHistory",
			summary: "List the most recently ended live playback sessions, newest first, with their reason and duration",
			description: "List the most recently ended live playback sessions, newest first, with their reason and duration.",
		},
	})
	.delete(
		"/:sessionId",
		async ({ params, query, set }) => {
			await adminLiveSessionsService.terminateSession(params.sessionId, query.reason);
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("admin-live-session-terminate", 30),
			params: SessionIdParams,
			query: t.Optional(t.Object({ reason: t.Optional(t.String({ maxLength: 200 })) })),
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "deleteAdminLiveActivity",
				summary: "Terminate/kill an active video playback stream on the server",
				description: "Terminate/kill an active video playback stream on the server.",
			},
		},
	)
	.get(
		"/:sessionId/log",
		async ({ params, request }) => {
			const archive = await adminLiveSessionsService.getSessionLog(params.sessionId, request.signal);

			return attachmentResponse(archive.data, { filename: archive.filename, contentType: "application/zip" });
		},
		{
			rateLimit: routeLimit("admin-live-session-log", 10),
			params: SessionIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, ...BinaryResponseSchema },
			detail: {
				operationId: "getAdminLiveActivityLog",
				summary: "Download a session's FFmpeg logs",
				description:
					"Download the FFmpeg logs of a live or recently ended playback session as a zip: every operation log the session wrote, plus a timeline.json of its runs (start, end, exit code and error).",
			},
		},
	)
	.post("/terminate", async ({ body, actor }) => await adminLiveSessionsService.terminateSessions(body, actor), {
		rateLimit: routeLimit("admin-live-session-bulk-terminate", 10),
		body: BulkTerminateSessionsSchema,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: BulkResultSchema },
		detail: {
			operationId: "terminateAdminLiveActivity",
			summary: "Terminate several playback streams at once",
			description:
				"Terminate several playback streams at once. Each one is attempted on its own and reported, and the outcome is audited. With dryRun: true nothing is terminated and no playback events are emitted; the response reports what would happen.",
		},
	});
