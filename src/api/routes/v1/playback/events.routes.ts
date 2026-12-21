import type { ApiKeyScope } from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { extractAuthCookiesForRequest } from "@/api/middleware/auth/auth-cookies.utils";
import { assertWebSocketRequestOrigin } from "@/api/middleware/auth/auth-origin.guard";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { rateLimitMiddleware } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel } from "@/api/schemas/common/common.schema";
import { wsProtocol } from "@/modules/realtime/ws-protocol.service";
import { isAdminProfileRestricted } from "@/services/users/profiles/profile-policy.service";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

const logger = createLogger("EventsRoutes");

/** Admin-only realtime events reach an administrator's socket only from a profile whose policy does not lock switching. */
export async function isAdminRealtimeSocket(
	role: string | undefined,
	profileId: string | undefined,
	apiKeyScope?: ApiKeyScope,
	profileLocked?: boolean,
): Promise<boolean> {
	if (profileLocked === true) return false;

	return role === "admin" && apiKeyScope !== "read_only" && !(await isAdminProfileRestricted(profileId));
}

/**
 * A request to the socket path without a complete WebSocket handshake must not
 * reach Elysia's Bun adapter, which answers it with a text 400 outside the API
 * envelope. Refusing it here keeps the error JSON; a complete handshake in a
 * process without a real server still ends in the adapter's 400.
 */
function assertWebSocketHandshake(request: Request): void {
	const headers = request.headers;
	const upgrade = headers.get("upgrade")?.toLowerCase();
	const connection = headers.get("connection")?.toLowerCase();
	const complete =
		upgrade === "websocket" &&
		connection?.includes("upgrade") === true &&
		(headers.get("sec-websocket-key")?.length ?? 0) > 0 &&
		headers.get("sec-websocket-version") === "13";
	if (complete) return;

	throw new DomainError("validation", "A websocket upgrade is required", { code: "validation.invalid_request" });
}

export const eventsRoutes = new Elysia({ prefix: "/events", tags: ["Realtime"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.ws("/ws", {
		detail: {
			operationId: "connectEvents",
			summary: "Connect to the realtime event socket",
			description:
				"Realtime event socket for the signed-in caller. Optional `profileId` selects the profile, `since` replays events after a sequence number, `scope` claims a scoped stream and `compact` opts into the compact envelope.",
		},
		// Socket transport bounds (payload size, send buffer) are server-wide Bun
		// options: see REALTIME_WEBSOCKET_OPTIONS in the realtime constants.
		query: t.Object({
			profileId: t.Optional(t.String()),
			/** Last event sequence the client saw; replay starts strictly after it. */
			since: t.Optional(t.Numeric({ minimum: 0 })),
			/** Scope claim, checked against the authenticated profile before any replay. */
			scope: t.Optional(t.String()),
			/** Opt in to the compact envelope: `data`/`timestamp` only, no legacy aliases. */
			compact: t.Optional(t.Literal("1")),
		}),
		async beforeHandle({ request, query, profile, user, session }) {
			// Origin first: a cross-site socket is refused before anything else.
			assertWebSocketRequestOrigin(request);
			assertWebSocketHandshake(request);
			if (!user) throw new DomainError("unauthorized", "Authentication required to connect to websocket", { code: "auth.required" });
			if (profile || !query.profileId) return;

			const profileUnlock = extractAuthCookiesForRequest(request).profileUnlock;
			const unlockToken = typeof profileUnlock === "string" ? profileUnlock : undefined;
			await wsProtocol.assertHandshakeProfile(user.id, query.profileId, unlockToken, session?.id);
		},
		async open(ws) {
			const { user, profile, profileLocked, session, apiKey, query } = ws.data;
			if (!user) {
				ws.close(4001, "Unauthorized");

				return;
			}

			const profileId = profile?.id ?? query.profileId;
			// Elysia invokes socket handlers without awaiting them: the handshake
			// below can still be reading the profile policy when the first frame
			// arrives. Track it so wsProtocol waits for that frame instead of
			// dropping it (the client sends subscribe_session once and never retries).
			const pending = (async () => {
				try {
					const isAdmin = await isAdminRealtimeSocket(user.role, profileId, apiKey?.scope, profileLocked);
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
				} catch (error) {
					// Elysia invokes the async socket handlers without awaiting them, so an
					// error here would otherwise surface as an unhandled rejection.
					logger.error("Realtime socket open failed", error, { userId: user.id, profileId: profileId ?? null });
					closeInternalError(ws);
				}
			})();
			wsProtocol.trackPendingOpen(ws, pending);
			await pending;
		},
		async message(ws, message) {
			try {
				await wsProtocol.onMessage(ws, message, ws.data.user?.id);
			} catch (error) {
				logger.error("Realtime socket message failed", error, {
					userId: ws.data.user?.id,
					profileId: ws.data.profile?.id ?? ws.data.query.profileId ?? null,
				});
				closeInternalError(ws);
			}
		},
		close(ws) {
			wsProtocol.onClose(ws);
		},
	});

function closeInternalError(ws: { close(code: number, reason: string): void }): void {
	try {
		ws.close(1011, "Internal error");
	} catch {
		// The peer may already have closed the socket.
	}
}
