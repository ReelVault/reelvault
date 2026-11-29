import {
	HeartbeatBodySchema,
	IdempotencyKeyHeadersSchema,
	MyPlaybackSessionsResponseSchema,
	StreamHeartbeatResponseSchema,
	StreamSeekResponseSchema,
	TranscodeProgressResponseSchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";
import { authMiddleware } from "@/api/middleware/auth.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/rate-limit.middleware";
import { BinaryResponseSchema, commonModel, ROUTE_ERRORS } from "@/api/schemas/common.schema";
import { SessionQueueResponseSchema } from "@/api/schemas/episode-navigation.schema";
import { MediaChaptersResponseSchema } from "@/api/schemas/media-chapters.schema";
import { PlaybackViewWithTechnicalStreamsSchema } from "@/api/schemas/media-file-technical.schema";
import { PlaybackDiagnosticsWithColorRangeSchema } from "@/api/schemas/playback-diagnostics.schema";
import {
	CreatePlaybackSessionWithHdrSchema,
	SessionHdrStatusSchema,
	SwitchPlaybackSessionBodySchema,
	SwitchPlaybackSessionHeadersSchema,
	SwitchPlaybackSessionResponseSchema,
} from "@/api/schemas/playback-session.schema";
import { MediaFileIdParams, SessionIdParams, SessionSegmentParams } from "@/api/schemas/route-params.schema";
import { SegmentDecisionViewSchema, SessionSegmentModesSchema } from "@/api/schemas/segment-decision.schema";
import { SubtitleDelayFieldSchema } from "@/api/schemas/subtitle-delay.schema";
import { assertRouteMediaAccess, assertRouteSessionAccess, requireProfileId } from "@/api/utils/access-context.utils";
import { withEtagResponse } from "@/api/utils/etag.utils";
import { classifyNetwork } from "@/modules/streaming/decisions/quality-profile.resolver";
import { diagnosticsService } from "@/modules/streaming/diagnostics/diagnostics.service";
import { playlistService } from "@/modules/streaming/playlist/playlist.service";
import { listMinePlaybackSessions } from "@/modules/streaming/runtime/streaming.runtime";
import { seekService } from "@/modules/streaming/seeking/seek.service";
import { segmentService } from "@/modules/streaming/segments/segment.service";
import { assertSessionOwnershipById } from "@/modules/streaming/sessions/session-access.guard";
import { sessionLifecycleService } from "@/modules/streaming/sessions/session-lifecycle.service";
import { toResourceActionContext } from "@/services/auth/resource-actions.service";
import { mediaService } from "@/services/media/media-files/media-files.service";
import { playbackViewService } from "@/services/media/playback-view.service";
import { heartbeatService } from "@/services/playback/heartbeat.service";
import { subtitleDelayService } from "@/services/playback/subtitle-delay.service";
import { serverCapabilitiesService } from "@/services/server/server-capabilities.service";
import { getStampedClientIp } from "@/utils/client-ip.utils";
import { byteRangeResponse } from "@/utils/http-range.utils";

export const playbackSessionsRoutes = new Elysia({ prefix: "/playback-sessions", tags: ["Playback Sessions"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.guard({ auth: true })
	.get(
		"/view/:mediaFileId",
		async ({ params, profile, request, set, user }) =>
			withEtagResponse(
				request,
				set,
				() =>
					playbackViewService.getPlaybackView(
						params.mediaFileId,
						profile?.id,
						toResourceActionContext(user, profile, serverCapabilitiesService.get()),
					),
				{
					// Progress/user-state changes are invalidated per profile by
					// invalidateProfileResponseBodies() on progress writes.
					profileId: profile?.id,
				},
			),
		{
			params: MediaFileIdParams,
			response: {
				...ROUTE_ERRORS.NOT_FOUND,
				200: t.Composite([
					PlaybackViewWithTechnicalStreamsSchema,
					SegmentDecisionViewSchema,
					MediaChaptersResponseSchema,
					SubtitleDelayFieldSchema,
				]),
			},
			deduplicate: {},
			detail: { description: "Get complete initial payload for starting playback (file, metadata, subtitles, markers, resume progress)." },
		},
	)
	.get("/mine", async ({ profile }) => await listMinePlaybackSessions(profile?.id), {
		response: { ...ROUTE_ERRORS.AUTH, 200: MyPlaybackSessionsResponseSchema },
		detail: { description: "List the calling profile's active playback sessions (remote-control page)." },
	})
	.post(
		"/",
		async ({ body, headers, request, status, user, profile }) => {
			await assertRouteMediaAccess({ user, profile }, body.mediaFileId);

			const network = classifyNetwork(getStampedClientIp(request.headers));
			// awaits: sequential — the session is created before its chapters and timing are read, so a replay sees current values
			const session = await sessionLifecycleService.createPlaybackSession(body, profile?.id, headers["idempotency-key"], user?.id, network);
			const [chapters, delay] = await Promise.all([
				mediaService.listChapters(body.mediaFileId),
				subtitleDelayService.getForFile(body.mediaFileId, requireProfileId(profile)),
			]);

			return status(201, { ...session, subtitleDelayMs: delay.subtitleDelayMs, ...(chapters.length > 0 ? { chapters } : {}) });
		},
		{
			rateLimit: routeLimit("playback-session", 30),
			body: CreatePlaybackSessionWithHdrSchema,
			headers: IdempotencyKeyHeadersSchema,
			response: {
				...ROUTE_ERRORS.VALIDATED_ADMIN,
				409: "error.response",
				429: "error.response",
				201: t.Composite([
					SessionQueueResponseSchema,
					SessionSegmentModesSchema,
					MediaChaptersResponseSchema,
					SubtitleDelayFieldSchema,
					SessionHdrStatusSchema,
				]),
			},
			detail: { description: "Create one idempotent, profile-owned HLS playback session." },
		},
	)
	.post(
		"/:sessionId/switch",
		async ({ params, body, headers, user, profile }) => {
			await assertRouteSessionAccess({ user, profile }, params.sessionId);

			return await sessionLifecycleService.switchPlaybackSession(params.sessionId, body, profile?.id, headers["idempotency-key"], user?.id);
		},
		{
			rateLimit: routeLimit("playback-switch", 30),
			params: SessionIdParams,
			body: SwitchPlaybackSessionBodySchema,
			headers: SwitchPlaybackSessionHeadersSchema,
			response: {
				...ROUTE_ERRORS.VALIDATED_NOT_FOUND,
				409: "error.response",
				429: "error.response",
				200: SwitchPlaybackSessionResponseSchema,
			},
			detail: {
				description:
					"Replace an active playback session at its current position with a new HLS playlist using the requested quality/audio/subtitle. Controlled by playback.liveSwitchEnabled (changes apply immediately, no restart).",
			},
		},
	)
	.get(
		"/:sessionId/playlist",
		async ({ params, set, user, profile, request }) => {
			await assertRouteSessionAccess({ user, profile }, params.sessionId);
			set.headers["Content-Type"] = "application/x-mpegURL";
			set.headers["Cache-Control"] = "no-store";

			return await playlistService.get(params.sessionId, request.signal);
		},
		{
			params: SessionIdParams,
			// Binary HLS manifest — handler returns a Response (m3u8 body), not JSON.
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, ...BinaryResponseSchema },
			detail: { description: "Get the HLS manifest for an active playback session." },
		},
	)
	.get(
		"/:sessionId/segments/:segment",
		async ({ params, request, set, profile }) => {
			assertSessionOwnershipById(params.sessionId, profile?.id);
			// The playlist (no-store) cache-busts every segment URI with the current
			// generation, so bytes are immutable per URL even though a seek rewrites
			// the same filenames. A stale URL from an older generation is never reissued.
			const contentType = params.segment === "init.mp4" ? "video/mp4" : "video/iso.segment";
			const baseHeaders: Record<string, string> = {
				"Content-Type": contentType,
				"Cache-Control": "private, max-age=3600, immutable",
				"Accept-Ranges": "bytes",
			};

			// Aborted clients must release the server-side segment wait (and never
			// trigger a fast seek) instead of holding it for the full timeout.
			const segment = await segmentService.get(params.sessionId, params.segment, request.signal);
			const ranged = byteRangeResponse(segment, request.headers.get("range"), baseHeaders);
			if (ranged) return ranged;

			for (const [key, value] of Object.entries(baseHeaders)) set.headers[key] = value;

			return segment;
		},
		{
			params: SessionSegmentParams,
			// Binary HLS segment — handler returns a Response (fMP4 body), not JSON.
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, ...BinaryResponseSchema },
			detail: { description: "Get an HLS fMP4 initialization or media segment." },
		},
	)
	.post(
		"/:sessionId/seek",
		async ({ params, body, user, profile }) => {
			await assertRouteSessionAccess({ user, profile }, params.sessionId);

			return await seekService.seek(params.sessionId, body.position);
		},
		{
			// The seek scheduler already debounces (300 ms) and serializes per
			// session; this caps a client that hammers non-buffered seeks, each of
			// which triggers a full ffmpeg restart. 5/s sustained is well above
			// human scrubbing and far below the global IP budget.
			rateLimit: routeLimit("playback-seek", 300),
			params: SessionIdParams,
			// Server clamps missing/null/non-finite positions into [0, duration].
			body: t.Object({ position: t.Optional(t.Nullable(t.Number())) }),
			response: { ...ROUTE_ERRORS.ADMIN_CONFLICT, 200: StreamSeekResponseSchema },
			detail: { description: "Seek the active session to a position; restarts the ffmpeg process when the target is not buffered." },
		},
	)
	.get(
		"/:sessionId/transcode-progress",
		async ({ params, user, profile }) => {
			await assertRouteSessionAccess({ user, profile }, params.sessionId);

			return await diagnosticsService.getTranscodeProgress(params.sessionId);
		},
		{
			params: SessionIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: TranscodeProgressResponseSchema },
			detail: { description: "How far the server has gotten transcoding/remuxing the file for this session." },
		},
	)
	.get(
		"/:sessionId/diagnostics",
		async ({ params, user, profile }) => {
			await assertRouteSessionAccess({ user, profile }, params.sessionId);

			return await diagnosticsService.getDiagnostics(params.sessionId);
		},
		{
			params: SessionIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: PlaybackDiagnosticsWithColorRangeSchema },
			detail: { description: "Buffer and segment diagnostics for the active session." },
		},
	)
	.post(
		"/:sessionId/heartbeat",
		async ({ params, body, user, profile }) => {
			await assertRouteSessionAccess({ user, profile }, params.sessionId);

			return await heartbeatService.execute(params.sessionId, body, user?.id);
		},
		{
			params: SessionIdParams,
			body: HeartbeatBodySchema,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: StreamHeartbeatResponseSchema },
			detail: {
				description: "Keep a playback session alive and report the current position; call it periodically while the player is open.",
			},
		},
	)
	.delete(
		"/mine",
		async ({ profile }) => {
			if (!profile?.id) return { closed: 0 };

			return { closed: await sessionLifecycleService.releaseAllPlaybackSessions(profile.id) };
		},
		{
			response: { ...ROUTE_ERRORS.AUTH, 200: t.Object({ closed: t.Integer({ minimum: 0 }) }) },
			detail: { description: "End every playback session of the calling profile (the close-all action on the remote-control page)." },
		},
	)
	.delete(
		"/:sessionId",
		async ({ params, set, user, profile }) => {
			await assertRouteSessionAccess({ user, profile }, params.sessionId);
			sessionLifecycleService.releasePlaybackSession(params.sessionId);
			set.status = 204;

			return null;
		},
		{
			params: SessionIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
			detail: { description: "Release a playback session without waiting for asynchronous cleanup." },
		},
	);
