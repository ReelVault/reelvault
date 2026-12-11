import { type ApiKeyScope, PlaybackCommandResponseSchema, PlaybackCommandSchema } from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { assertWebSocketRequestOrigin } from "@/api/middleware/auth/auth-origin.guard";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { SessionIdParams } from "@/api/schemas/common/route-params.schema";
import { assertRouteSessionAccess } from "@/api/utils/access-context.utils";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { wsProtocol } from "@/modules/realtime/ws-protocol.service";
import { isAdminProfileRestricted } from "@/services/users/profiles/profile-policy.service";
import { DomainError } from "@/utils/errors/domain.errors";
import { isNullish } from "@/utils/types/type.utils";

/** Admin-only realtime events reach an administrator's socket only from a profile whose policy does not lock switching. */
export async function isAdminRealtimeSocket(
	role: string | undefined,
	profileId: string | undefined,
	apiKeyScope?: ApiKeyScope,
): Promise<boolean> {
	return role === "admin" && apiKeyScope !== "read_only" && !(await isAdminProfileRestricted(profileId));
}

export const eventsRoutes = new Elysia({ prefix: "/events", tags: ["Realtime"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.post(
		"/playback-sessions/:sessionId/command",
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
			detail: { description: "Send a remote playback command (play, pause, seek, stop, setVolume) to an active session." },
		},
	)
	.ws("/ws", {
		// The protocol only carries tiny control frames; reject a hostile payload at
		// the socket layer instead of buffering it and checking its length in JS.
		maxPayloadLength: 16 * 1024,
		query: t.Object({
			profileId: t.Optional(t.String()),
			/** Last event sequence the client saw; replay starts strictly after it. */
			since: t.Optional(t.Numeric({ minimum: 0 })),
			/** Scope claim, checked against the authenticated profile before any replay. */
			scope: t.Optional(t.String()),
			/** Opt in to the compact envelope: `data`/`timestamp` only, no legacy aliases. */
			compact: t.Optional(t.Literal("1")),
		}),
		async beforeHandle({ request, query, profile, user, cookie }) {
			assertWebSocketRequestOrigin(request);
			if (!user) throw new DomainError("unauthorized", "Authentication required to connect to websocket", { code: "auth.required" });
			if (profile || !query.profileId) return;

			const unlockToken = typeof cookie.profile_unlock?.value === "string" ? cookie.profile_unlock.value : undefined;
			await wsProtocol.assertHandshakeProfile(user.id, query.profileId, unlockToken);
		},
		async open(ws) {
			const { user, profile, session, apiKey, query } = ws.data;
			if (!user) {
				ws.close(4001, "Unauthorized");

				return;
			}

			const profileId = profile?.id ?? query.profileId;
			const isAdmin = await isAdminRealtimeSocket(user.role, profileId, apiKey?.scope);
			// The peer may have closed while the policy was read; registering it now would leak the connection.
			if (ws.raw.readyState > 1) return;

			wsProtocol.onOpen(ws, {
				userId: user.id,
				profileId: profileId ?? null,
				sessionId: session?.id ?? null,
				apiKeyId: apiKey?.id ?? null,
				readOnly: apiKey?.scope === "read_only",
				isAdmin,
				compact: query.compact === "1",
				since: query.since,
				scope: query.scope,
			});
		},
		async message(ws, message) {
			await wsProtocol.onMessage(ws, message, ws.data.user?.id);
		},
		close(ws) {
			wsProtocol.onClose(ws);
		},
	});
