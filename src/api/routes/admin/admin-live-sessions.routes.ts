import { AdminEndedLiveSessionsResponseSchema, AdminLiveActivityResponseSchema } from "@reelvault/sdk/common";
import { t } from "elysia";
import { routeLimit } from "@/api/middleware/rate-limit.middleware";
import { BinaryResponseSchema, ROUTE_ERRORS } from "@/api/schemas/common.schema";
import { SessionIdParams } from "@/api/schemas/route-params.schema";
import { actorContext } from "@/api/utils/audit-context.utils";
import { attachmentResponse } from "@/api/utils/binary-response.utils";
import { ENDED_SESSION_HISTORY_LIMIT } from "@/modules/streaming/runtime/ended-session.history";
import { adminLiveSessionsService } from "@/services/admin/admin-live-sessions.service";
import { adminShell } from "./admin-shell.routes";

/** How many ended sessions the history returns when the request does not ask for a count. */
const ENDED_SESSIONS_PAGE = 50;

const BulkTerminateWithDryRunSchema = t.Object({
	sessionIds: t.Array(t.String({ minLength: 1, maxLength: 128 }), { minItems: 1, maxItems: 100 }),
	reason: t.Optional(t.String({ maxLength: 200 })),
	dryRun: t.Optional(t.Boolean()),
});

const BulkTerminateWithDryRunResultSchema = t.Object({
	terminated: t.Integer({ minimum: 0 }),
	failed: t.Integer({ minimum: 0 }),
	dryRun: t.Boolean(),
	/** Present on a dry run: the number of sessions that would be terminated. */
	wouldTerminate: t.Optional(t.Integer({ minimum: 0 })),
	results: t.Array(
		t.Object({
			sessionId: t.String(),
			success: t.Boolean(),
			errorCode: t.Optional(t.String()),
		}),
	),
});

export const adminLiveSessionsRoutes = adminShell({ prefix: "/live-activity", tags: ["Admin"] })
	.get(
		"",
		async () => {
			return await adminLiveSessionsService.getLiveActivity();
		},
		{
			rateLimit: routeLimit("admin-live-activity", 120),
			response: { ...ROUTE_ERRORS.ADMIN, 200: AdminLiveActivityResponseSchema },
			detail: {
				description: "Get real-time live streaming sessions and active connected devices.",
			},
		},
	)
	.get("/history", async ({ query }) => await adminLiveSessionsService.getEndedSessions(query.limit ?? ENDED_SESSIONS_PAGE), {
		rateLimit: routeLimit("admin-live-activity-history", 120),
		query: t.Optional(t.Object({ limit: t.Optional(t.Integer({ minimum: 1, maximum: ENDED_SESSION_HISTORY_LIMIT })) })),
		response: { ...ROUTE_ERRORS.ADMIN, 200: AdminEndedLiveSessionsResponseSchema },
		detail: {
			description: "List the most recently ended live playback sessions, newest first, with their reason and duration.",
		},
	})
	.delete(
		"/:sessionId",
		async ({ params, query }) => {
			return await adminLiveSessionsService.terminateSession(params.sessionId, query.reason);
		},
		{
			rateLimit: routeLimit("admin-live-session-terminate", 30),
			params: SessionIdParams,
			query: t.Optional(t.Object({ reason: t.Optional(t.String({ maxLength: 200 })) })),
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "success.response" },
			detail: {
				description: "Terminate/kill an active video playback stream on the server.",
			},
		},
	)
	.get(
		"/:sessionId/log",
		async ({ params }) => {
			const archive = await adminLiveSessionsService.getSessionLog(params.sessionId);

			return attachmentResponse(archive.data, { filename: archive.filename, contentType: "application/zip" });
		},
		{
			rateLimit: routeLimit("admin-live-session-log", 10),
			params: SessionIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, ...BinaryResponseSchema },
			detail: {
				description:
					"Download the FFmpeg logs of a live or recently ended playback session as a zip: every operation log the session wrote, plus a timeline.json of its runs (start, end, exit code and error).",
			},
		},
	)
	.post(
		"/terminate",
		async ({ body, user, request }) => await adminLiveSessionsService.terminateSessions(body, actorContext({ user, request })),
		{
			rateLimit: routeLimit("admin-live-session-bulk-terminate", 10),
			body: BulkTerminateWithDryRunSchema,
			response: { ...ROUTE_ERRORS.ADMIN, 200: BulkTerminateWithDryRunResultSchema },
			detail: {
				description:
					"Terminate several playback streams at once. Each one is attempted on its own and reported, and the outcome is audited. With dryRun: true nothing is terminated and no playback events are emitted; the response reports what would happen.",
			},
		},
	);
