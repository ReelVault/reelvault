import { Elysia, t } from "elysia";

import { rateLimitMiddleware } from "@/api/middleware/http/rate-limit.middleware";
import { BinaryResponseSchema, commonModel, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { idParams } from "@/api/schemas/common/route-params.schema";
import { serveSessionPlaylist, serveSessionSegment } from "@/api/utils/session-stream.utils";
import { MAX_LINK_LENGTH } from "@/modules/streaming/cast/cast-token.utils";
import { resolveCastStream } from "@/modules/streaming/cast/cast-url.service";
import { assertSegmentAccess } from "@/modules/streaming/sessions/session-access.guard";
import { assertActiveStreamAccess } from "@/modules/streaming/sessions/stream-access.guard";

/** A cast link is a signed token, not a row id, so it keeps the token module's own bound. */
const castLinkSchema = t.String({ minLength: 1, maxLength: MAX_LINK_LENGTH, description: "Cast link." });
const CastStreamParams = t.Object({ ...idParams("sessionId").properties, link: castLinkSchema });
const CastSegmentParams = t.Object({ ...idParams("sessionId", "segment").properties, link: castLinkSchema });

/**
 * The HLS routes a cast receiver plays. They take no cookie: the cast link in the path is the credential, and each request
 * re-checks that its session is still live. They live apart from the playback-session routes, which require a signed-in user.
 */
export const castStreamRoutes = new Elysia({ prefix: "/playback-sessions", tags: ["Playback Sessions"] })
	.use(commonModel)
	.use(rateLimitMiddleware)
	.get(
		"/:sessionId/cast/:link/playlist",
		async ({ params, request, server, set }) => {
			const { claims, session } = resolveCastStream(params.sessionId, params.link);
			// Profile blocks and plugin policy still apply to a cast, so a revoked profile stops at its next playlist fetch.
			await assertActiveStreamAccess({ userId: claims.userId, profileId: session.profileId, mediaFileId: session.mediaFileId });

			return await serveSessionPlaylist(params.sessionId, request, set, server);
		},
		{
			params: CastStreamParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.FORBIDDEN_NOT_FOUND, ...BinaryResponseSchema },
			detail: {
				operationId: "getPlaybackSessionCastPlaylist",
				summary: "Get the HLS manifest for a cast receiver",
				security: [],
				description: "Get the HLS manifest for a cast receiver. Authorised by a cast link instead of a session cookie.",
			},
		},
	)
	.get(
		"/:sessionId/cast/:link/segments/:segment",
		async ({ params, request, set, server }) => {
			const { claims, session } = resolveCastStream(params.sessionId, params.link);
			await assertSegmentAccess(session, params.sessionId, claims.userId);

			return await serveSessionSegment(params.sessionId, params.segment, request, set, server);
		},
		{
			params: CastSegmentParams,
			response: { 400: "error.response", 401: "error.response", 403: "error.response", 404: "error.response", ...BinaryResponseSchema },
			detail: {
				operationId: "getPlaybackSessionCastSegment",
				summary: "Get an HLS fMP4 segment for a cast receiver",
				security: [],
				description: "Get an HLS fMP4 segment for a cast receiver. Authorised by a cast link instead of a session cookie.",
			},
		},
	);
