import {
	CastUrlResponseSchema,
	ClosedCountResponseSchema,
	CreatePlaybackSessionSchema,
	HeartbeatBodySchema,
	IdempotencyKeyHeadersSchema,
	IncludeQuerySchema,
	MediaChaptersResponseSchema,
	MyPlaybackSessionsResponseSchema,
	PlaybackCommandResponseSchema,
	PlaybackCommandSchema,
	PlaybackSessionByIdResponseSchema,
	SessionHdrStatusSchema,
	SessionQueueResponseSchema,
	SessionSegmentModesSchema,
	StreamHeartbeatResponseSchema,
	StreamSeekResponseSchema,
	SubtitleDelayFieldSchema,
	SwitchPlaybackSessionBodySchema,
	SwitchPlaybackSessionResponseSchema,
	TranscodeProgressResponseSchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";
import { API_ROUTER_PREFIX } from "@/api/api.constants";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { BinaryResponseSchema, commonModel, FieldsSchema, projectedResponseSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { MediaFileIdParams, SessionIdParams, SessionSegmentParams } from "@/api/schemas/common/route-params.schema";
import { PlaybackViewWithTechnicalStreamsSchema } from "@/api/schemas/media/media-file-technical.schema";
import { PlaybackDiagnosticsWithColorRangeSchema } from "@/api/schemas/playback/playback-diagnostics.schema";
import { SwitchPlaybackSessionHeadersSchema } from "@/api/schemas/playback/playback-session.schema";
import { assertRouteMediaAccess, assertRouteSessionAccess, requireProfileId } from "@/api/utils/access-context.utils";
import { withEtagResponse } from "@/api/utils/etag.utils";
import { serveSessionPlaylist, serveSessionSegment } from "@/api/utils/session-stream.utils";
import { env } from "@/config/env.config";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { assertCastEnabled, issueCastLink } from "@/modules/streaming/cast/cast-url.service";
import { classifyNetwork } from "@/modules/streaming/decisions/quality-profile.resolver";
import { diagnosticsService } from "@/modules/streaming/diagnostics/diagnostics.service";
import { listMinePlaybackSessions } from "@/modules/streaming/runtime/streaming.runtime";
import { seekService } from "@/modules/streaming/seeking/seek.service";
import { assertSegmentAccess, assertSessionAccess, assertSessionOwnershipById } from "@/modules/streaming/sessions/session-access.guard";
import { sessionLifecycleService } from "@/modules/streaming/sessions/session-lifecycle.service";
import { toResourceActionContext } from "@/services/auth/permissions/resource-actions.service";
import { parseMetadataIncludes } from "@/services/catalog/metadata/records/metadata-state.reader";
import { mediaService } from "@/services/media/media-files/media-files.service";
import { PLAYBACK_VIEW_SECTIONS, playbackViewService } from "@/services/media/playback-view.service";
import { subtitleDelayService } from "@/services/playback/preferences/subtitle-delay.service";
import { heartbeatService } from "@/services/playback/progress/heartbeat.service";
import { serverCapabilitiesService } from "@/services/server/server-capabilities.service";
import { assertMediaFileVisibleToProfile } from "@/services/users/ratings/content-rating.service";
import { assertUserId, DomainError } from "@/utils/errors/domain.errors";
import { getStampedClientIp } from "@/utils/http/client-ip.utils";
import { normalizeHttpUrl, parseOriginUrl } from "@/utils/http/http.utils";
import { isNullish } from "@/utils/types/type.utils";

/**
 * The playlist URL a cast receiver opens. It is built on `APP_PUBLIC_URL` when the operator set one, otherwise on the origin the
 * caller reached the server by, which is the address the receiver can reach on the same network.
 */
function castPlaylistUrl(requestUrl: string, sessionId: string, link: string): string {
	let origin: string | undefined;
	if (env.APP_PUBLIC_URL) {
		try {
			origin = normalizeHttpUrl(env.APP_PUBLIC_URL).origin;
		} catch {
			// An unparseable configured URL yields no origin; the request's own origin is the fallback below.
		}
	}
	origin ??= parseOriginUrl(requestUrl)?.origin;
	if (!origin) {
		throw new DomainError("validation", "Request has no Host header to build a cast URL from", { code: "network.host_required" });
	}

	return `${origin}${API_ROUTER_PREFIX}/playback-sessions/${sessionId}/cast/${link}/playlist`;
}

const PLAYBACK_SESSION_INCLUDES = ["transcode", "diagnostics"] as const;
const PLAYBACK_SESSION_INCLUDE_NAMES: ReadonlySet<string> = new Set(PLAYBACK_SESSION_INCLUDES);

/** `GET /:sessionId` query: `fields` plus the named fragments; an unknown name is refused by the handler (400), not the schema. */
const PlaybackSessionByIdQuerySchema = t.Composite([FieldsSchema, IncludeQuerySchema]);

export const playbackSessionsRoutes = new Elysia({ prefix: "/playback-sessions", tags: ["Playback Sessions"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.guard({ auth: true })
	.get(
		"/view/:mediaFileId",
		async ({ params, profile, query, request, set, user }) => {
			// An unknown section name is refused here, before any read runs.
			const included = parseMetadataIncludes(query.include, new Set(PLAYBACK_VIEW_SECTIONS));
			const include = new Set(PLAYBACK_VIEW_SECTIONS.filter((section) => included.has(section)));

			return await withEtagResponse(
				request,
				set,
				async () => {
					await assertMediaFileVisibleToProfile(profile?.id, params.mediaFileId);

					return await playbackViewService.getPlaybackView(
						params.mediaFileId,
						profile?.id,
						toResourceActionContext(user, profile, serverCapabilitiesService.get()),
						include,
					);
				},
				{
					// Progress/user-state changes are invalidated per profile by
					// invalidateProfileResponseBodies() on progress writes.
					profileId: profile?.id,
				},
			);
		},
		{
			params: MediaFileIdParams,
			query: IncludeQuerySchema,
			response: {
				...ROUTE_ERRORS.VALIDATED_NOT_FOUND,
				200: PlaybackViewWithTechnicalStreamsSchema,
			},
			deduplicate: {},
			detail: {
				operationId: "getPlaybackSessionsView",
				summary: "Initial payload for starting playback",
				description:
					"Initial payload for starting playback. The core — the media file, its title and the effective preferences — is always returned; `include` adds the named sections (episode, markers, subtitles, progress, nextEpisode, actions, chapters, subtitleDelayMs, segments, segmentModes). An unknown section name answers 400 `validation.invalid_include`.",
			},
		},
	)
	.post(
		"/",
		async ({ body, headers, request, status, user, profile, session: authSession, apiKey }) => {
			await assertRouteMediaAccess({ user, profile }, body.mediaFileId);

			const network = classifyNetwork(getStampedClientIp(request.headers));
			// awaits: sequential — the session is created before its chapters and timing are read, so a replay sees current values
			const session = await sessionLifecycleService.createPlaybackSession(body, profile?.id, headers["idempotency-key"], {
				userId: user?.id,
				network,
				authSessionId: authSession?.id,
				apiKeyId: apiKey?.id,
			});
			const [chapters, delay] = await Promise.all([
				mediaService.listChapters(body.mediaFileId),
				subtitleDelayService.getForFile(body.mediaFileId, requireProfileId(profile)),
			]);

			return status(201, { ...session, subtitleDelayMs: delay.subtitleDelayMs, ...(chapters.length > 0 ? { chapters } : {}) });
		},
		{
			rateLimit: routeLimit("playback-session", 30),
			body: CreatePlaybackSessionSchema,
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
			detail: {
				operationId: "createPlaybackSession",
				summary: "Create one idempotent, profile-owned HLS playback session",
				description: "Create one idempotent, profile-owned HLS playback session.",
			},
		},
	)
	.post(
		"/:sessionId/switch",
		async ({ params, body, headers, user, profile, session: authSession, apiKey }) => {
			await assertRouteSessionAccess({ user, profile }, params.sessionId);

			return await sessionLifecycleService.switchPlaybackSession(params.sessionId, body, profile?.id, headers["idempotency-key"], {
				userId: user?.id,
				authSessionId: authSession?.id,
				apiKeyId: apiKey?.id,
			});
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
				operationId: "switchPlaybackSession",
				summary: "Switch a playback session to a new playlist",
				description:
					"Replace an active playback session at its current position with a new HLS playlist using the requested quality/audio/subtitle. Controlled by playback.liveSwitchEnabled (changes apply immediately, no restart).",
			},
		},
	)
	.get(
		"/:sessionId/playlist",
		async ({ params, server, set, user, profile, request }) => {
			await assertRouteSessionAccess({ user, profile }, params.sessionId);
			return await serveSessionPlaylist(params.sessionId, request, set, server);
		},
		{
			params: SessionIdParams,
			// Binary HLS manifest — handler returns a Response (m3u8 body), not JSON.
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, ...BinaryResponseSchema },
			detail: {
				operationId: "getPlaybackSessionPlaylist",
				summary: "Get the HLS manifest for an active playback session",
				description: "Get the HLS manifest for an active playback session.",
			},
		},
	)
	.get(
		"/:sessionId/segments/:segment",
		async ({ params, request, set, profile, user }) => {
			const session = assertSessionOwnershipById(params.sessionId, profile?.id);
			await assertSegmentAccess(session, params.sessionId, user?.id);

			return await serveSessionSegment(params.sessionId, params.segment, request, set);
		},
		{
			params: SessionSegmentParams,
			// Binary HLS segment — handler returns a Response (fMP4 body), not JSON.
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, ...BinaryResponseSchema },
			detail: {
				operationId: "getPlaybackSessionSegment",
				summary: "Get an HLS fMP4 initialization or media segment",
				description: "Get an HLS fMP4 initialization or media segment.",
			},
		},
	)
	.post(
		"/:sessionId/cast-links",
		async ({ params, request, set, user, profile }) => {
			assertCastEnabled();
			const userId = user?.id;
			assertUserId(userId);

			const session = await assertSessionAccess(params.sessionId, userId, profile?.id);
			const issued = issueCastLink({ sessionId: params.sessionId, mediaFileId: session.mediaFileId, userId });
			// The link is a bearer credential, so no cache may keep the response.
			set.headers["Cache-Control"] = "no-store";

			return {
				url: castPlaylistUrl(request.url, params.sessionId, issued.link),
				expiresAt: new Date(issued.expiresAt).toISOString(),
			};
		},
		{
			rateLimit: routeLimit("playback-cast-url", 30),
			params: SessionIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 429: "error.response", 200: CastUrlResponseSchema },
			detail: {
				operationId: "createPlaybackSessionCastLink",
				summary: "Mint a time-limited playlist URL that a cast receiver opens without a session cookie",
				description:
					"Mint a time-limited playlist URL that a cast receiver opens without a session cookie. Refused with cast.disabled while the cast setting is off.",
			},
		},
	)
	.post(
		"/:sessionId/seek",
		async ({ params, body, request, user, profile }) => {
			await assertRouteSessionAccess({ user, profile }, params.sessionId);

			return await seekService.seek(params.sessionId, body.position, request.signal);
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
			detail: {
				operationId: "seekPlaybackSession",
				summary: "Seek the active session to a position; restarts the ffmpeg process when the target is not buffered",
				description: "Seek the active session to a position; restarts the ffmpeg process when the target is not buffered.",
			},
		},
	)
	.post(
		"/:sessionId/commands",
		async ({ params, body, user, profile }) => {
			await assertRouteSessionAccess({ user, profile }, params.sessionId);
			const delivered = realtimeService.sendPlaybackCommand(params.sessionId, body, profile?.id);

			return {
				delivered,
				command: body.type,
				...(isNullish(body.position) ? {} : { position: body.position }),
				...(isNullish(body.relative) ? {} : { relative: body.relative }),
				...(isNullish(body.volume) ? {} : { volume: body.volume }),
			};
		},
		{
			rateLimit: routeLimit("playback-command", 240),
			params: SessionIdParams,
			body: PlaybackCommandSchema,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: PlaybackCommandResponseSchema },
			detail: {
				operationId: "createPlaybackSessionCommand",
				summary: "Send a remote playback command (play, pause, seek, stop, setVolume) to an active session",
				description: "Send a remote playback command (play, pause, seek, stop, setVolume) to an active session.",
			},
		},
	)
	.get(
		"/:sessionId",
		async ({ params, query, user, profile }) => {
			// An unknown include is refused here, before any read runs.
			const included = parseMetadataIncludes(query.include, PLAYBACK_SESSION_INCLUDE_NAMES);

			try {
				await assertRouteSessionAccess({ user, profile }, params.sessionId);
			} catch (error) {
				// A session of another profile (or an admin-terminated one) must not be
				// distinguishable from a missing session on this read.
				if (error instanceof DomainError && (error.code === "stream.session_not_owned" || error.code === "stream.session_terminated")) {
					throw new DomainError("not_found", `Playback session not found: ${params.sessionId}`, {
						code: "stream.session_not_found",
						cause: error,
					});
				}
				throw error;
			}

			const core = sessionLifecycleService.getPlaybackSessionById(params.sessionId, query.fields);
			if (!core) {
				throw new DomainError("not_found", `Playback session not found: ${params.sessionId}`, { code: "stream.session_not_found" });
			}

			const [transcode, diagnostics] = await Promise.all([
				included.has("transcode") ? diagnosticsService.getTranscodeProgress(params.sessionId) : Promise.resolve(),
				included.has("diagnostics") ? diagnosticsService.getDiagnostics(params.sessionId) : Promise.resolve(),
			]);

			return {
				...core,
				...(transcode === undefined ? {} : { transcode }),
				...(diagnostics === undefined ? {} : { diagnostics }),
			};
		},
		{
			params: SessionIdParams,
			query: PlaybackSessionByIdQuerySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 200: projectedResponseSchema(PlaybackSessionByIdResponseSchema) },
			detail: {
				operationId: "getPlaybackSession",
				summary: "Retrieve one playback session as a resource",
				description:
					"Retrieve one playback session as a resource. The response is the stored session core by default; `include` adds its transcode progress (`transcode`) or its buffer and segment diagnostics (`diagnostics`), exactly as the standalone routes answer them. An unknown include value answers 400 `validation.invalid_include`. A session of another profile answers the same 404 as a missing session.",
			},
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
			detail: {
				operationId: "getPlaybackSessionTranscodeProgress",
				summary: "How far the server has gotten transcoding/remuxing the file for this session",
				description: "How far the server has gotten transcoding/remuxing the file for this session.",
			},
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
			detail: {
				operationId: "getPlaybackSessionDiagnostics",
				summary: "Buffer and segment diagnostics for the active session",
				description: "Buffer and segment diagnostics for the active session.",
			},
		},
	)
	.post(
		"/:sessionId/heartbeat",
		async ({ params, body, user, profile }) => {
			await assertRouteSessionAccess({ user, profile }, params.sessionId);

			return await heartbeatService.execute(params.sessionId, body, user?.id);
		},
		{
			rateLimit: routeLimit("playback-heartbeat", 120),
			params: SessionIdParams,
			body: HeartbeatBodySchema,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: StreamHeartbeatResponseSchema },
			detail: {
				operationId: "heartbeatPlaybackSession",
				summary: "Keep a playback session alive",
				description: "Keep a playback session alive and report the current position; call it periodically while the player is open.",
			},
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
			rateLimit: routeLimit("playback-session-stop", 60),
			params: SessionIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "deletePlaybackSession",
				summary: "Release a playback session without waiting for asynchronous cleanup",
				description: "Release a playback session without waiting for asynchronous cleanup.",
			},
		},
	);

/** The caller's own playback sessions: the remote-control page. */
const MY_SESSIONS_INCLUDE_NAMES: ReadonlySet<string> = new Set(["display"]);

/** Title display fields of a session row, answered only with `include=display`. */
const MY_SESSION_DISPLAY_KEYS = ["metadataId", "releaseDate", "bitRate", "episodeTitle", "episodeNumber", "seasonNumber"] as const;

export const mePlaybackSessionsRoutes = new Elysia({ prefix: "/me/playback-sessions", tags: ["Playback Sessions"] })
	.use(commonModel)
	.use(authMiddleware)
	.guard({ auth: true, profileRequired: true })
	.get(
		"/",
		async ({ profile, query }) => {
			const included = parseMetadataIncludes(query.include, MY_SESSIONS_INCLUDE_NAMES);
			const page = await listMinePlaybackSessions(profile?.id);
			if (included.has("display")) return page;

			return {
				data: page.data.map((row) => {
					const result = { ...row };
					for (const key of MY_SESSION_DISPLAY_KEYS) Reflect.deleteProperty(result, key);

					return result;
				}),
			};
		},
		{
			query: t.Composite([IncludeQuerySchema]),
			response: { ...ROUTE_ERRORS.AUTH, 200: MyPlaybackSessionsResponseSchema },
			detail: {
				operationId: "listMePlaybackSessions",
				summary: "List my playback sessions",
				description:
					"List the calling profile's active playback sessions (remote-control page). Each row is the session summary by default; `include=display` adds the title id, release date, bit rate and the episode's title, number and season. An unknown include value answers 400 `validation.invalid_include`.",
			},
		},
	)
	.post(
		"/bulk-delete",
		async ({ profile }) => {
			if (!profile?.id) return { closed: 0 };

			return { closed: await sessionLifecycleService.releaseAllPlaybackSessions(profile.id) };
		},
		{
			rateLimit: routeLimit("playback-sessions-stop-mine", 30),
			body: t.Object({ all: t.Literal(true, { description: "Close every session of the calling profile." }) }),
			response: { ...ROUTE_ERRORS.VALIDATED, 200: ClosedCountResponseSchema },
			detail: {
				operationId: "bulkDeleteMePlaybackSessions",
				summary: "End all my playback sessions",
				description: "End every playback session of the calling profile (the close-all action on the remote-control page).",
			},
		},
	);
