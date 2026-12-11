import { serverConfig } from "@/config/server/server.config";
import { CAST_LINK_TTL_MS, type CastLinkClaims, mintCastLink, verifyCastLink } from "@/modules/streaming/cast/cast-token.utils";
import type { SessionAccessInfo } from "@/modules/streaming/runtime/session-state/session.store";
import { sessionLifecycleService } from "@/modules/streaming/sessions/session-lifecycle.service";
import { resolveSessionAccess } from "@/modules/streaming/sessions/stream-access.guard";
import { DomainError } from "@/utils/errors/domain.errors";

/**
 * Refuses casting while the `cast.enabled` setting is off. It is read per request, so switching it off also stops the links
 * that are already out.
 */
export function assertCastEnabled(): void {
	if (!serverConfig.cast.enabled) throw new DomainError("forbidden", "Casting is turned off on this server", { code: "cast.disabled" });
}

export interface IssuedCastLink {
	readonly link: string;
	/** Epoch milliseconds. */
	readonly expiresAt: number;
}

/** Mints a link for a session the caller has already been checked to stream. */
export function issueCastLink(claims: Pick<CastLinkClaims, "sessionId" | "mediaFileId" | "userId">, now = Date.now()): IssuedCastLink {
	const expiresAt = now + CAST_LINK_TTL_MS;

	return { link: mintCastLink({ ...claims, expiresAt }), expiresAt };
}

export interface ResolvedCastStream {
	readonly claims: CastLinkClaims;
	readonly session: SessionAccessInfo;
}

/**
 * Resolves the live session a cast link opens. A link for another session is refused, and a link whose session has ended
 * is answered as not found, because the live lookup finds nothing for it.
 */
export function resolveCastStream(pathSessionId: string, link: string, now = Date.now()): ResolvedCastStream {
	assertCastEnabled();

	const verdict = verifyCastLink(link, now);
	if (verdict.status === "expired") throw new DomainError("unauthorized", "Cast link has expired", { code: "cast.link_expired" });
	if (verdict.status === "invalid") throw new DomainError("unauthorized", "Cast link is not valid", { code: "cast.link_invalid" });

	const { claims } = verdict;
	if (claims.sessionId !== pathSessionId) {
		throw new DomainError("forbidden", "Cast link belongs to another playback session", { code: "cast.link_mismatch" });
	}

	const session = resolveSessionAccess(
		claims.sessionId,
		(id) => sessionLifecycleService.getSessionAccess(id),
		(id) => sessionLifecycleService.getTerminatedSession(id),
	);
	if (session.mediaFileId !== claims.mediaFileId) {
		throw new DomainError("forbidden", "Cast link belongs to another media file", { code: "cast.link_mismatch" });
	}

	return { claims, session };
}
