import type { ApiKeyScope, Session, User } from "@reelvault/sdk/common";

import { env } from "@/config/env.config";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { getOrSetSession, touchCachedSession } from "@/integrations/better-auth/better-auth.session-cache";
import { sessionsRepository } from "@/repositories/auth/sessions.repository";
import { type ProfileRow, profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { apiKeysService } from "@/services/admin/access/api-keys.service";
import { isTwoFactorLoginAllowed } from "@/services/auth/two-factor/two-factor.policy";
import { profileSessionLockService } from "@/services/users/profiles/profile-session-lock.service";
import { normalizeAccountRole } from "@/utils/auth/role.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { getNormalizedPathname } from "@/utils/http/http.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { isProfileLocked } from "@/utils/profiles/profile-unlock.utils";
import { isNonEmptyString } from "@/utils/types/type.utils";

import { isSessionWithinPolicy, resolveSessionLimits } from "./session-policy.service";
import { auditSessionRevocation } from "./session-revocation.service";

const logger = createLogger("SessionResolver");
const AUTH_CREDENTIALS_REGEX = /(?:^|;\s*)(?:__Secure-|__Host-)?(?:better-auth\.|session_token=)/;
/** How stale `updatedAt` may be before an accepted session records activity; well under the 60 s minimum idle. */
const SESSION_ACTIVITY_TOUCH_MS = 5_000;

/** The principal behind a request: the account, its session and the selected profile. */
export interface ResolvedSession {
	user: User | null;
	session: Session | null;
	profile: ProfileRow | null;
	/** True when the client named a PIN-protected profile it did not unlock: fail closed, never "no profile". */
	profileLocked?: boolean | undefined;
	/** The integration key the request presented, when it came in through one; null for a cookie session. */
	apiKey?: { id: string; scope: ApiKeyScope } | null | undefined;
}

/** A ban without an expiry holds until it is lifted; a timed ban ends once its expiry has passed. */
function isBlockedAccount(user: { banned: boolean; banExpires?: string | null | undefined }, now: Date): boolean {
	return user.banned && (!user.banExpires || new Date(user.banExpires).getTime() > now.getTime());
}

/** Why a cookie session must be revoked before it can be used, or null when it is still valid. */
function sessionRejectionReason(
	user: User,
	session: Session,
	now: Date,
): "account_blocked" | "session_policy" | "two_factor_required" | null {
	if (isBlockedAccount(user, now)) return "account_blocked";
	if (!isSessionWithinPolicy(session, user, now)) return "session_policy";
	if (!isTwoFactorLoginAllowed(user)) return "two_factor_required";

	return null;
}

interface ResolvedProfile {
	profile: ProfileRow | null;
	locked: boolean;
}

/**
 * Applies the profile-PIN lock uniformly across credential types: a
 * PIN-protected profile resolves to no profile unless the request carries a
 * valid signed unlock token, and is reported as locked so guards fail closed
 * instead of treating the request as an unrestricted account with no profile.
 */
async function resolveCurrentProfile(
	request: Request,
	selectedProfileId: unknown,
	unlockValue: unknown,
	userId: string,
	sessionId?: string,
): Promise<ResolvedProfile> {
	const profileId = selectedProfileId ?? request.headers.get("x-profile-id");
	let rawProfile: ProfileRow | null = null;
	if (typeof profileId === "string") {
		rawProfile = (await profilesRepository.findByPrimaryIdCached(profileId)) ?? null;
	}
	const ownedProfile: ProfileRow | null = rawProfile?.userId === userId ? rawProfile : null;
	if (!ownedProfile) return { profile: null, locked: false };

	const unlockToken = typeof unlockValue === "string" ? unlockValue : undefined;
	if (isProfileLocked(ownedProfile, unlockToken, env.BETTER_AUTH_SECRET, sessionId)) return { profile: null, locked: true };

	return { profile: ownedProfile, locked: false };
}

function toUser(value: Record<string, unknown>): User {
	const banExpires = value.banExpires;
	let banExpiresIso: string | null = null;
	if (banExpires instanceof Date) banExpiresIso = banExpires.toISOString();
	else if (isNonEmptyString(banExpires)) banExpiresIso = banExpires;

	return {
		id: String(value.id),
		createdAt: toDate(value.createdAt).toISOString(),
		updatedAt: toDate(value.updatedAt).toISOString(),
		name: String(value.name),
		email: String(value.email),
		emailVerified: value.emailVerified === true,
		image: isNonEmptyString(value.image) ? value.image : null,
		role: normalizeAccountRole(value.role),
		banned: value.banned === true,
		banReason: isNonEmptyString(value.banReason) ? value.banReason : null,
		banExpires: banExpiresIso,
		twoFactorEnabled: value.twoFactorEnabled === true,
		sessionLifetimeSeconds: readPolicySeconds(value, "sessionLifetimeSeconds"),
		sessionIdleSeconds: readPolicySeconds(value, "sessionIdleSeconds"),
	};
}

function toSession(value: Record<string, unknown>): Session {
	const now = new Date();

	return {
		id: typeof value.id === "string" ? value.id : "",
		createdAt: value.createdAt ? toDate(value.createdAt).toISOString() : now.toISOString(),
		updatedAt: value.updatedAt ? toDate(value.updatedAt).toISOString() : now.toISOString(),
		userId: typeof value.userId === "string" ? value.userId : "",
		ipAddress: isNonEmptyString(value.ipAddress) ? value.ipAddress : null,
		userAgent: isNonEmptyString(value.userAgent) ? value.userAgent : null,
		impersonatedBy: isNonEmptyString(value.impersonatedBy) ? value.impersonatedBy : null,
		expiresAt: value.expiresAt ? toDate(value.expiresAt).toISOString() : now.toISOString(),
	};
}

function toDate(value: unknown): Date {
	if (value instanceof Date) return value;

	const date = new Date(String(value));
	if (Number.isNaN(date.getTime()))
		throw new DomainError("internal", "Better Auth returned an invalid user timestamp", { code: "auth.invalid_timestamp" });

	return date;
}

/** Better Auth's user type predates the policy columns; read them without widening its contract. */
function readPolicySeconds(user: object, key: string): number | null {
	const value: unknown = Reflect.get(user, key);

	return typeof value === "number" ? value : null;
}

/**
 * Records activity for an accepted session when it carries an idle timeout; the
 * 5 s session cache already bounds writes to at most one per cache miss. Sessions
 * without an idle limit need no timestamp for authorization.
 */
async function touchSessionActivity(sessionToken: string | undefined, session: Session, user: User, now: Date): Promise<void> {
	const { idleSeconds } = resolveSessionLimits(user);
	if (idleSeconds === null) return;

	const lastActivityMs = new Date(session.updatedAt).getTime();
	if (Number.isFinite(lastActivityMs) && now.getTime() - lastActivityMs < SESSION_ACTIVITY_TOUCH_MS) return;

	await sessionsRepository.touchActivity({ userId: user.id, sessionId: session.id, at: now });
	session.updatedAt = now.toISOString();
	touchCachedSession(sessionToken, now);
}

/**
 * Cheap necessary condition for {@link AUTH_CREDENTIALS_REGEX}: every header it can match
 * contains one of these literals, so a miss rules a credential out without the regex scan.
 */
function mightCarryAuthCookie(cookie: string): boolean {
	return cookie.includes("better-auth.") || cookie.includes("session_token=");
}

/**
 * Whether a cookie header names a credential the session resolver could act on. Handles
 * both plain HTTP (no prefix) and HTTPS (__Secure- / __Host-) cookie variants.
 */
function hasAuthCookie(cookieHeader: string | null): boolean {
	return cookieHeader !== null && AUTH_CREDENTIALS_REGEX.test(cookieHeader);
}

export const sessionResolver = {
	serviceName: "SessionResolver",
	logger,

	/** The principal of a request that carries no usable credential. */
	anonymous(): ResolvedSession {
		return { user: null, session: null, profile: null };
	},

	/** Whether the cookie header names a credential at all, so no session lookup is worth starting. */
	hasCookieCredentials(cookieHeader: string | null): boolean {
		return hasAuthCookie(cookieHeader);
	},

	/** Cheap necessary condition for the credential regex, checked before the full cookie scan. */
	mightCarryCookieCredentials(cookieHeader: string | null): boolean {
		return cookieHeader !== null && mightCarryAuthCookie(cookieHeader);
	},

	/** The principal behind a machine integration key. */
	async fromApiKey(request: Request, apiKey: string, selectedProfileId: unknown): Promise<ResolvedSession> {
		const principal = await apiKeysService.authenticate(apiKey);
		if (!principal) return sessionResolver.anonymous();

		if (request.method !== "GET" && principal.scope === "read_only") {
			throw new DomainError("forbidden", "This API key is read-only", { code: "api_key.read_only" });
		}

		// The cached principal carries the full owner record — guards and audit consumers read
		// role/ban state from it. Account security writes drop that cache (see revokeUserSessions),
		// so a blocked owner still loses the key at once, the same way a blocked account loses
		// its sessions.
		const user = principal.user;
		if (isBlockedAccount(user, new Date()) || !isTwoFactorLoginAllowed(user)) return sessionResolver.anonymous();

		// An API key has no browser session, so a profile_unlock cookie can never unlock a PIN profile for it.
		const resolvedProfile = await resolveCurrentProfile(request, selectedProfileId, null, user.id);

		return {
			user,
			session: null,
			profile: resolvedProfile.profile,
			...(resolvedProfile.locked ? { profileLocked: true } : {}),
			apiKey: { id: principal.id, scope: principal.scope },
		};
	},

	/** The principal behind a better-auth session cookie. */
	async fromSessionCookie(
		request: Request,
		selectedProfileId: unknown,
		unlockValue: unknown,
		sessionToken: string | undefined,
	): Promise<ResolvedSession> {
		// `disableCookieCache` forces a DB read: the signed session cookie cache
		// would otherwise mask revocation, bans, role changes and password resets
		// for up to 5 minutes (a demoted admin kept `role:"admin"`). The 5 s
		// in-memory cache below keeps that guarantee while avoiding a DB read per
		// HLS segment.
		// `sessionToken` arrives pre-extracted by the auth derive; better-auth still
		// reads the header itself, so the token only keys the 5 s memo below.
		// `disableRefresh` keeps better-auth from writing `updatedAt` before the
		// policy check below saw the previous activity timestamp.
		const readSession = () =>
			betterAuthApi.getSession({ headers: request.headers, query: { disableCookieCache: true, disableRefresh: true } });
		let session: Awaited<ReturnType<typeof readSession>>;
		if (sessionToken) {
			session = await getOrSetSession(sessionToken, readSession);
		} else {
			session = await readSession();
		}
		if (!session) {
			logger.debug("Missing session", {
				method: request.method,
				path: getNormalizedPathname(request),
			});

			return sessionResolver.anonymous();
		}

		const user = toUser(session.user);
		const viewerSession = toSession(session.session);
		const now = new Date();
		// A ban must end every credential at once, including a still-valid cookie.
		// The lifetime/idle and 2FA checks run here as well, so the 5 s session
		// cache cannot extend an expired or abandoned session by a few seconds.
		// A rejected session is removed instead of left usable again later.
		const rejectionReason = sessionRejectionReason(user, viewerSession, now);
		if (rejectionReason) {
			if (viewerSession.id) {
				const revoked = await sessionsRepository.deleteForUser({ userId: user.id, sessionId: viewerSession.id });
				if (revoked) {
					auditSessionRevocation(
						viewerSession.id,
						{ reason: rejectionReason, userId: user.id },
						{ actorUserId: user.id, headers: request.headers },
					);
				}
			}

			return sessionResolver.anonymous();
		}
		if (viewerSession.id) await touchSessionActivity(sessionToken, viewerSession, user, now);

		// A session held in a switch-locked profile stays there whatever profile the cookie names.
		const lockedProfile = await profileSessionLockService.lockedProfile(viewerSession.id, user.id);
		let resolvedProfile: ResolvedProfile;
		if (lockedProfile) {
			resolvedProfile = { profile: lockedProfile, locked: false };
		} else {
			resolvedProfile = await resolveCurrentProfile(request, selectedProfileId, unlockValue, user.id, viewerSession.id);
		}

		return {
			user,
			session: viewerSession,
			profile: resolvedProfile.profile,
			...(resolvedProfile.locked ? { profileLocked: true } : {}),
		};
	},
};
